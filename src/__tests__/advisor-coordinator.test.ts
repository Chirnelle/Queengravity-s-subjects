import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { AdvisorCoordinator } from '../hub/bridges/advisorCoordinator';
import { computeWorkspaceId, computeWorkspaceSnapshotHash } from '../hub/bridges/advisorSnapshot';
import { createHubRuntime, type HubRuntime } from '../hub/index';
import { HubStateStore } from '../hub/stateStore';

const tempDirs: string[] = [];
const servers: http.Server[] = [];
const runtimes: HubRuntime[] = [];

function makeTmp(prefix = 'agy-req010c-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** A git repository with one commit: the snapshot hash (like Ask-Neon's) only covers repo roots. */
function makeGitWs(prefix = 'agy-ws-'): string {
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
});

interface CapturedRequest {
  url: string;
  method: string;
  body: any;
}

async function startMockDaemon(state: { nextDirective: any }) {
  const requests: CapturedRequest[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      let body: any = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = raw;
      }
      requests.push({ url: req.url ?? '', method: req.method ?? '', body });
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
  return { port, requests };
}

function makeNonSoloEnv(): NodeJS.ProcessEnv {
  return { ...process.env, AGY_SOLO: '0', AGY_DELEGATION_DEPTH: '0' };
}

function hubFetch(
  port: number,
  token: string,
  method: string,
  pathname: string,
  body?: unknown,
  headers: Record<string, string> = {},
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
          ...headers,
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

describe('REQ-010: AdvisorCoordinator session-scoped BOSS + manager queue', () => {
  it('enters Gemini lead for one session only, pushes redacted facts, queues for manager, reports, and restores on exit', async () => {
    const dataDir = makeTmp('agy-data-');
    const hubDir = path.join(dataDir, 'hub');
    const ws = makeGitWs('agy-ws-');
    fs.mkdirSync(path.join(ws, 'src', 'allowed'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'src', 'allowed', 'file.ts'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(ws, '.env'), 'SECRET=do-not-leak\n', 'utf8');

    const daemonState: { nextDirective: any } = { nextDirective: null };
    const daemon = await startMockDaemon(daemonState);
    const runtimeFilePath = path.join(makeTmp('agy-rt-'), 'runtime.json');
    fs.writeFileSync(
      runtimeFilePath,
      JSON.stringify({ host: '127.0.0.1', port: daemon.port, local_token: 'tok-local-req010-test' }),
      'utf8',
    );

    const store = new HubStateStore({ dataDir });
    const globalModeBefore = store.getState().architecture?.mode;
    const coord = new AdvisorCoordinator({
      store,
      hubDir,
      instance: 'inst-req010',
      runtimeFilePath,
      env: makeNonSoloEnv(),
      allowWriteEdits: true,
    });

    // Solo mode must reject enter without mutating session architecture.
    const soloCoord = new AdvisorCoordinator({
      store,
      hubDir,
      instance: 'inst-req010',
      runtimeFilePath,
      env: { ...process.env, AGY_SOLO: '1' },
    });
    await expect(soloCoord.leadEnter({ sessionId: 'sess-solo', workspacePath: ws })).rejects.toMatchObject({
      code: 'SOLO_MODE_ACTIVE',
      status: 409,
    });
    expect(store.getSessionSettings('sess-solo')).toBeUndefined();

    const entered = await coord.leadEnter({ sessionId: 'sess-A', workspacePath: ws });
    expect(entered.ok).toBe(true);
    expect(entered.architectureMode).toBe('boss');
    expect(entered.workspaceId).toBe(computeWorkspaceId(ws));
    expect(store.getEffectiveState('sess-A').architecture?.mode).toBe('boss');
    expect(store.getEffectiveState('sess-B').architecture?.mode).toBe('boss');
    expect(store.getState().architecture?.mode).toBe('boss');

    // Facts were pushed and redacted (no absolute workspace path or local token).
    const factsReq = daemon.requests.find((r) => r.url === '/api/v1/directives/facts');
    expect(factsReq).toBeTruthy();
    expect(factsReq!.body.version).toBe(1);
    expect(factsReq!.body.runtime.sessionId).toBe('sess-A');
    expect(factsReq!.body.workspaceEvidence.snapshotHash).toMatch(/^[a-f0-9]{64}$/);
    const factsSerialized = JSON.stringify(factsReq!.body);
    expect(factsSerialized).not.toContain(ws);
    expect(factsSerialized).not.toContain('tok-local-req010-test');
    expect(factsSerialized).not.toContain('do-not-leak');

    const fork = coord.leadRegisterFork({ parentSessionId: 'sess-A', forkSessionId: 'sess-fork' });
    expect(fork.ok).toBe(true);
    expect(fork.alreadyRegistered).toBe(false);
    expect(store.getEffectiveState('sess-fork').architecture?.mode).toBe('boss');
    expect(store.getState().architecture?.mode).toBe('boss');

    const snapshotHash = computeWorkspaceSnapshotHash(ws);
    expect(snapshotHash).toMatch(/^[a-f0-9]{64}$/);
    daemonState.nextDirective = {
      version: 1,
      directiveId: 'dir-001',
      chainId: 'chain-001',
      hopCount: 1,
      maxHops: 2,
      status: 'RELEASED',
      workspacePath: ws,
      sessionId: 'sess-fork',
      snapshotHash,
      confirmedByUser: true,
      confirmedAt: new Date(Date.now() - 1000).toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      kind: 'task_packet',
      writeDomain: 'src',
      allowedPaths: ['src/allowed'],
      permissionMode: 'acceptEdits',
      allowShell: false,
      objective: `Add a verified helper under ${ws}/src/allowed using Bearer tok-local-req010-test`,
      acceptanceCriteria: [`Helper exists under ${ws}/src/allowed`],
    };

    const polled = await coord.pollOnce();
    expect({ polled, requests: daemon.requests.map((r) => `${r.method} ${r.url}`) }).toMatchObject({
      polled: { handled: true, status: 'DEFERRED', code: 'QUEUED_FOR_MANAGER' },
    });

    const inbox = coord.getManagerInbox({ sessionId: 'sess-A' });
    expect(inbox.items.map((item) => item.itemId)).toContain('dir-001');
    expect(inbox.items[0]?.instructions.length).toBeGreaterThan(0);
    const inboxSerialized = JSON.stringify(inbox);
    expect(inboxSerialized).not.toContain(ws);
    expect(inboxSerialized).not.toContain('tok-local-req010-test');
    expect(inbox.items[0]?.objective).toContain('<workspace>');
    expect(inbox.items[0]?.acceptanceCriteria[0]).toContain('<workspace>');
    expect(() => coord.getManagerInbox({ sessionId: 'sess-other' })).toThrow(/outside the active Gemini-lead scope/i);

    const claimed = coord.claimManagerItem({ directiveId: 'dir-001', sessionId: 'sess-fork' });
    expect(claimed.item.status).toBe('claimed');
    expect(claimed.item.claimedBy).toBe('sess-fork');
    const claimedSerialized = JSON.stringify(claimed.item);
    expect(claimedSerialized).not.toContain(ws);
    expect(claimedSerialized).not.toContain('tok-local-req010-test');
    expect(claimed.item.objective).toContain('<workspace>');
    expect(() => coord.claimManagerItem({ directiveId: 'dir-001', sessionId: 'sess-A' })).toThrow(
      /claimed by another session/i,
    );

    await expect(
      coord.reportManagerItem({
        directiveId: 'dir-001',
        sessionId: 'sess-A',
        status: 'COMPLETED',
        summary: 'wrong claimant',
      }),
    ).rejects.toMatchObject({ code: 'MANAGER_ITEM_CLAIMED', status: 409 });

    await expect(
      coord.reportManagerItem({
        directiveId: 'dir-001',
        sessionId: 'sess-fork',
        status: 'COMPLETED',
        summary: 'bad path',
        modifiedPaths: ['src/outside.ts'],
      }),
    ).rejects.toMatchObject({ code: 'ALLOWED_PATHS_VIOLATION', status: 403 });
    await expect(
      coord.reportManagerItem({
        directiveId: 'dir-001',
        sessionId: 'sess-fork',
        status: 'COMPLETED',
        summary: 'bad env',
        modifiedPaths: ['src/allowed/.env'],
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN_PATH', status: 400 });

    const reported = await coord.reportManagerItem({
      directiveId: 'dir-001',
      sessionId: 'sess-fork',
      status: 'COMPLETED',
      summary: `Verified against ${ws}/src/allowed/file.ts using Bearer tok-local-req010-test`,
      modifiedPaths: ['src/allowed/file.ts'],
    });
    expect(reported.ok).toBe(true);
    expect(reported.item.status).toBe('completed');
    const reportedSerialized = JSON.stringify(reported.item);
    expect(reportedSerialized).not.toContain(ws);
    expect(reportedSerialized).not.toContain('tok-local-req010-test');
    expect(reported.item.report?.summary).toContain('<workspace>');
    const reportReq = daemon.requests.find((r) => r.url === '/api/v1/directives/dir-001/report');
    expect(reportReq).toBeTruthy();
    const reportSerialized = JSON.stringify(reportReq!.body);
    expect(reportSerialized).not.toContain(ws);
    expect(reportSerialized).not.toContain('tok-local-req010-test');
    expect(reportReq!.body.modifiedPaths).toEqual(['src/allowed/file.ts']);

    const exited = await coord.leadExit({ sessionId: 'sess-A' });
    expect(exited.ok).toBe(true);
    expect(exited.restored).toBe(true);
    expect(exited.restoredSessions.sort()).toEqual(['sess-A', 'sess-fork']);
    expect(store.getSessionSettings('sess-A')).toBeUndefined();
    expect(store.getSessionSettings('sess-fork')).toBeUndefined();
    expect(store.getEffectiveState('sess-B').architecture?.mode).toBe(globalModeBefore);
    expect(store.getState().architecture?.mode).toBe(globalModeBefore);
    expect(coord.getSnapshotSummary().leadActive).toBe(false);
    expect(coord.getSnapshotSummary().enabled).toBe(false);
  });

  it('restores previous session override, preserves user changes, and recovers from snapshot after restart', async () => {
    const dataDir = makeTmp('agy-data-');
    const hubDir = path.join(dataDir, 'hub');
    const ws = makeTmp('agy-ws-');
    const store = new HubStateStore({ dataDir });
    const coord = new AdvisorCoordinator({
      store,
      hubDir,
      instance: 'inst-req010',
      env: makeNonSoloEnv(),
    });

    store.setSessionArchitectureOverride('sess-prev', { mode: 'demiurge' });
    await coord.leadEnter({ sessionId: 'sess-prev', workspacePath: ws });
    expect(store.getEffectiveState('sess-prev').architecture?.mode).toBe('boss');
    const exitPrev = await coord.leadExit({ sessionId: 'sess-prev' });
    expect(exitPrev.restoredSessions).toEqual(['sess-prev']);
    expect(store.getSessionSettings('sess-prev')?.architecture?.mode).toBe('demiurge');
    expect(store.getState().architecture?.mode).toBe('auto');

    // If the user manually changes the architecture during lead, exit must not overwrite it.
    await coord.leadEnter({ sessionId: 'sess-user', workspacePath: ws });
    store.setSessionArchitectureOverride('sess-user', { mode: 'orchestrator' });
    const exitUser = await coord.leadExit({ sessionId: 'sess-user' });
    expect(exitUser.restoredSessions).toEqual([]);
    expect(store.getSessionSettings('sess-user')?.architecture?.mode).toBe('orchestrator');
    expect(store.getState().architecture?.mode).toBe('auto');

    // Hub restart restores the persisted lead scope while the session is still effectively boss.
    await coord.leadEnter({ sessionId: 'sess-restart', workspacePath: ws });
    const stateFile = path.join(hubDir, 'advisor-lead-state.json');
    expect(fs.existsSync(stateFile)).toBe(true);
    const restartCoord = new AdvisorCoordinator({
      store,
      hubDir,
      instance: 'inst-req010-restarted',
      env: makeNonSoloEnv(),
    });
    expect(restartCoord.getSnapshotSummary().leadActive).toBe(true);
    expect(restartCoord.getSnapshotSummary().leadScopes.map((s) => s.primarySessionId)).toEqual(['sess-restart']);
    expect(restartCoord.getSnapshotSummary().enabled).toBe(true);
    const restoredExit = await restartCoord.leadExit({ sessionId: 'sess-restart' });
    expect(restoredExit.restored).toBe(true);
    expect(restoredExit.restoredSessions).toEqual(['sess-restart']);
    expect(store.getSessionSettings('sess-restart')).toBeUndefined();
    expect(store.getState().architecture?.mode).toBe('auto');
    expect(fs.existsSync(stateFile)).toBe(false);

    // If the user switched that session away from boss, restart must NOT restore it (scope pruned).
    const switchedDataDir = makeTmp('agy-data-');
    const switchedHubDir = path.join(switchedDataDir, 'hub');
    const switchedWs = makeTmp('agy-ws-');
    const switchedStore = new HubStateStore({ dataDir: switchedDataDir });
    const switchedCoord = new AdvisorCoordinator({
      store: switchedStore,
      hubDir: switchedHubDir,
      instance: 'inst-req010-switched',
      env: makeNonSoloEnv(),
    });
    await switchedCoord.leadEnter({ sessionId: 'sess-switched', workspacePath: switchedWs });
    const switchedStateFile = path.join(switchedHubDir, 'advisor-lead-state.json');
    expect(fs.existsSync(switchedStateFile)).toBe(true);
    switchedStore.setSessionArchitectureOverride('sess-switched', { mode: 'demiurge' });
    const prunedCoord = new AdvisorCoordinator({
      store: switchedStore,
      hubDir: switchedHubDir,
      instance: 'inst-req010-pruned',
      env: makeNonSoloEnv(),
    });
    expect(prunedCoord.getSnapshotSummary().leadActive).toBe(false);
    expect(prunedCoord.getSnapshotSummary().leadScopes).toEqual([]);
    expect(fs.existsSync(switchedStateFile)).toBe(false);

    // Daemon-supplied previous snapshot still recovers when no persisted lead scope exists.
    const snapshotDataDir = makeTmp('agy-data-');
    const snapshotStore = new HubStateStore({ dataDir: snapshotDataDir });
    snapshotStore.setSessionArchitectureOverride('sess-snapshot', { mode: 'boss' });
    snapshotStore.setArchitectureMode('boss');
    const snapshotCoord = new AdvisorCoordinator({
      store: snapshotStore,
      hubDir: path.join(snapshotDataDir, 'hub'),
      instance: 'inst-req010-snapshot',
      env: makeNonSoloEnv(),
    });
    const recovered = await snapshotCoord.leadExit({
      sessionId: 'sess-snapshot',
      previousArchitecture: { hadOverride: false, architecture: null },
    });
    expect(recovered.restored).toBe(true);
    expect(recovered.recoveredFromSnapshot).toBe(true);
    expect(snapshotStore.getSessionSettings('sess-snapshot')).toBeUndefined();
    expect(snapshotStore.getState().architecture?.mode).toBe('demiurge');
  });

  it('exposes scoped advisor HTTP routes, keeps BOSS isolation per session, and updates snapshot.advisor', async () => {
    const dataDir = makeTmp('agy-data-');
    const ws = makeTmp('agy-ws-');
    const daemonState: { nextDirective: any } = { nextDirective: null };
    const daemon = await startMockDaemon(daemonState);
    const runtimeFilePath = path.join(makeTmp('agy-rt-'), 'runtime.json');
    fs.writeFileSync(
      runtimeFilePath,
      JSON.stringify({ host: '127.0.0.1', port: daemon.port, local_token: 'tok-http-req010' }),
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

    const noAuth = await hubFetch(runtime.port, '', 'GET', '/_hub/advisor/status');
    expect(noAuth.status).toBe(401);
    const withOrigin = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/advisor/status', undefined, {
      Origin: 'http://evil.example',
    });
    expect(withOrigin.status).toBe(403);

    const initialStatus = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/advisor/status');
    expect(initialStatus.status).toBe(200);
    expect(initialStatus.json.advisor.initialized).toBe(false);
    expect(initialStatus.json.advisor.enabled).toBe(false);

    const enter = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/advisor/lead/enter', {
      sessionId: 'sess-A',
      workspacePath: ws,
    });
    expect(enter.status).toBe(200);
    expect(enter.json.architectureMode).toBe('boss');
    expect(enter.json.bridgeEnabled).toBe(true);
    expect(enter.json.scope.allowedSessionIds).toEqual(['sess-A']);

    const archA = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/architecture', undefined, {
      'X-AGY-Session-Id': 'sess-A',
    });
    expect(archA.json.architecture.mode).toBe('boss');
    const archB = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/architecture', undefined, {
      'X-AGY-Session-Id': 'sess-B',
    });
    expect(archB.json.architecture.mode).toBe('boss');

    const stateA = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/state', undefined, {
      'X-AGY-Session-Id': 'sess-A',
    });
    expect(stateA.json.state.architecture.mode).toBe('boss');
    expect(stateA.json.advisor.leadActive).toBe(true);
    expect(stateA.json.advisor.enabled).toBe(true);
    expect(stateA.json.advisor.workspaceId).toBe(computeWorkspaceId(ws));
    expect(JSON.stringify(stateA.json.advisor)).not.toContain(ws);
    expect(JSON.stringify(stateA.json.advisor)).not.toContain('tok-http-req010');

    const stateB = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/state', undefined, {
      'X-AGY-Session-Id': 'sess-B',
    });
    expect(stateB.json.state.architecture.mode).toBe('boss');

    // BOSS hard gate is enforced for the scoped session only on existing dispatch routes.
    // C1 hard gate: without a claimed manager directive BOSS rejects dispatch with 409 BOSS_DIRECTIVE_REQUIRED before packet checks.
    const offloadA = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/offload', {
      sessionId: 'sess-A',
      prompt: 'do something',
    });
    expect(offloadA.status).toBe(409);
    expect(offloadA.json.code).toBe('BOSS_DIRECTIVE_REQUIRED');
    const offloadB = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/offload', {
      sessionId: 'sess-B',
      prompt: 'do something',
    });
    expect(offloadB.status).toBe(409);
    expect(offloadB.json.code).toBe('BOSS_DIRECTIVE_REQUIRED');

    const fork = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/advisor/lead/register-fork', {
      parentSessionId: 'sess-A',
      forkSessionId: 'sess-fork',
      workspacePath: ws,
    });
    expect(fork.status).toBe(200);
    expect(fork.json.scope.allowedSessionIds).toEqual(['sess-A', 'sess-fork']);

    const exit = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/advisor/lead/exit', {
      sessionId: 'sess-A',
      workspacePath: ws,
    });
    expect(exit.status).toBe(200);
    expect(exit.json.restored).toBe(true);
    const archAafter = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/architecture', undefined, {
      'X-AGY-Session-Id': 'sess-A',
    });
    expect(archAafter.json.architecture.mode).not.toBe('boss');
    const archGlobalAfter = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/architecture');
    expect(archGlobalAfter.json.architecture.mode).toBe('auto');
    const finalStatus = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/advisor/status');
    expect(finalStatus.json.advisor.leadActive).toBe(false);
    expect(finalStatus.json.advisor.enabled).toBe(false);
  });

  it('synchronizes leadEnter and leadExit with Hub global architecture mode', async () => {
    const dataDir = makeTmp('agy-data-');
    const hubDir = path.join(dataDir, 'hub');
    const ws = makeTmp('agy-ws-');
    const store = new HubStateStore({ dataDir });
    const coord = new AdvisorCoordinator({
      store,
      hubDir,
      instance: 'inst-req010',
      env: makeNonSoloEnv(),
    });

    expect(store.getPublicSnapshot().state.architecture?.mode).toBe('auto');
    await coord.leadEnter({ sessionId: 'sess-global', workspacePath: ws });
    expect(store.getPublicSnapshot().state.architecture?.mode).toBe('boss');
    expect(store.getEffectiveState('sess-global').architecture?.mode).toBe('boss');

    await coord.leadExit({ sessionId: 'sess-global' });
    expect(store.getPublicSnapshot().state.architecture?.mode).toBe('auto');
    expect(store.getEffectiveState('sess-global').architecture?.mode).not.toBe('boss');
  });

  it('preserves global boss across nested scopes and restores captured mode on last exit', async () => {
    const dataDir = makeTmp('agy-data-');
    const hubDir = path.join(dataDir, 'hub');
    const ws = makeTmp('agy-ws-');
    const store = new HubStateStore({ dataDir });
    const coord = new AdvisorCoordinator({
      store,
      hubDir,
      instance: 'inst-req010',
      env: makeNonSoloEnv(),
    });

    store.setArchitectureMode('orchestrator');
    await coord.leadEnter({ sessionId: 'a', workspacePath: ws });
    expect(store.getPublicSnapshot().state.architecture?.mode).toBe('boss');
    coord.leadRegisterFork({ parentSessionId: 'a', forkSessionId: 'af', workspacePath: ws });
    await coord.leadEnter({ sessionId: 'a', workspacePath: ws });
    expect(store.getPublicSnapshot().state.architecture?.mode).toBe('boss');
    await coord.leadEnter({ sessionId: 'b', workspacePath: ws });
    expect(store.getPublicSnapshot().state.architecture?.mode).toBe('boss');
    await coord.leadExit({ sessionId: 'a' });
    expect(store.getPublicSnapshot().state.architecture?.mode).toBe('boss');
    await coord.leadExit({ sessionId: 'b' });
    expect(store.getPublicSnapshot().state.architecture?.mode).toBe('orchestrator');

    await coord.leadEnter({ sessionId: 'c', workspacePath: ws });
    expect(store.getPublicSnapshot().state.architecture?.mode).toBe('boss');
    store.setArchitectureMode('demiurge');
    await coord.leadExit({ sessionId: 'c' });
    expect(store.getPublicSnapshot().state.architecture?.mode).toBe('demiurge');

    await coord.leadEnter({ sessionId: 'd', workspacePath: ws });
    expect(store.getPublicSnapshot().state.architecture?.mode).toBe('boss');
    await coord.leadExit({ sessionId: 'd', restoreArchitecture: false });
    expect(store.getPublicSnapshot().state.architecture?.mode).toBe('boss');
    store.setArchitectureMode('demiurge');
  });

  it('defaults allowWriteEdits to true on leadEnter, supports runtime toggle + persistence, and respects explicit false', async () => {
    const dataDir = makeTmp('agy-data-');
    const hubDir = path.join(dataDir, 'hub');
    const ws = makeTmp('agy-ws-');
    const store = new HubStateStore({ dataDir });
    const coord = new AdvisorCoordinator({
      store,
      hubDir,
      instance: 'inst-write-default',
      env: makeNonSoloEnv(),
    });

    expect(coord.getStatus().allowWriteEdits).toBe(false);
    await coord.leadEnter({ sessionId: 'sess-w', workspacePath: ws });
    expect(coord.getStatus().allowWriteEdits).toBe(true);

    const toggledOff = coord.setAllowWriteEdits(false);
    expect(toggledOff.allowWriteEdits).toBe(false);
    expect(coord.getStatus().allowWriteEdits).toBe(false);

    // Persisted toggle survives coordinator restart
    const coord2 = new AdvisorCoordinator({
      store,
      hubDir,
      instance: 'inst-write-default',
      env: makeNonSoloEnv(),
    });
    expect(coord2.getStatus().allowWriteEdits).toBe(false);
    coord2.setAllowWriteEdits(true);
    expect(coord2.getStatus().allowWriteEdits).toBe(true);

    // Explicit allowWriteEdits: false in constructor stays false on leadEnter
    const dataDir2 = makeTmp('agy-data-explicit-');
    const store2 = new HubStateStore({ dataDir: dataDir2 });
    const coordExplicitFalse = new AdvisorCoordinator({
      store: store2,
      hubDir: path.join(dataDir2, 'hub'),
      instance: 'inst-explicit-false',
      env: makeNonSoloEnv(),
      allowWriteEdits: false,
    });
    await coordExplicitFalse.leadEnter({ sessionId: 'sess-ef', workspacePath: ws });
    expect(coordExplicitFalse.getStatus().allowWriteEdits).toBe(false);
  });

  it('exposes /_hub/advisor/write-edits, /_hub/advisor/lead/workers, and /_hub/advisor/lead/dispatch guards', async () => {
    const dataDir = makeTmp('agy-data-http-');
    const ws = makeGitWs();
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
    const entered = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/advisor/lead/enter', {
      sessionId: 'sess-boss-http',
      workspacePath: ws,
    });
    expect(entered.status).toBe(200);
    const status1 = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/advisor/status');
    expect(status1.json.advisor.allowWriteEdits).toBe(true);

    const toggled = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/advisor/write-edits', {
      allowWriteEdits: false,
    });
    expect(toggled.status).toBe(200);
    expect(toggled.json.allowWriteEdits).toBe(false);

    const workers = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/advisor/lead/workers');
    expect(workers.status).toBe(200);
    expect(workers.json.ok).toBe(true);
    expect(Array.isArray(workers.json.workers)).toBe(true);

    // Middle-manager /_hub/delegate is still strictly blocked by BOSS_DIRECTIVE_REQUIRED
    const blockedMgr = await hubFetch(
      runtime.port,
      runtime.token,
      'POST',
      '/_hub/delegate',
      { prompt: 'unauthorized manager call' },
      { 'X-AGY-Session-Id': 'sess-boss-http' },
    );
    expect(blockedMgr.status).toBe(409);
    expect(blockedMgr.json.code).toBe('BOSS_DIRECTIVE_REQUIRED');

    // Direct lead dispatch rejects missing leadCommandId and honors kill switch
    const missingId = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/advisor/lead/dispatch', {
      action: 'offload',
      prompt: 'hello',
    });
    expect(missingId.status).toBe(400);
    expect(missingId.json.code).toBe('LEAD_COMMAND_ID_REQUIRED');

    await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/advisor/emergency-stop', { reason: 'test stop' });
    const pausedDispatch = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/advisor/lead/dispatch', {
      leadCommandId: 'lcmd_test_1',
      action: 'offload',
      prompt: 'hello',
    });
    expect(pausedDispatch.status).toBe(403);
    expect(pausedDispatch.json.code).toBe('WRITE_PAUSED');
  });
});
