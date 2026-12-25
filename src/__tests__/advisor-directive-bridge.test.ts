import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AdvisorDirectiveBridge,
  discoverAdvisorRuntime,
  isForbiddenDirectivePath,
  type AdvisorDirectiveV1,
} from '../hub/bridges/advisorDirectiveBridge';
import { HubStateStore } from '../hub/stateStore';

const tempDirs: string[] = [];
function makeTmp(prefix = 'agy-req010-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeDirective(workspacePath: string, overrides: Partial<AdvisorDirectiveV1> = {}): AdvisorDirectiveV1 {
  return {
    version: 1,
    directiveId: 'dir-001',
    chainId: 'chain-1',
    hopCount: 1,
    maxHops: 2,
    status: 'RELEASED',
    workspacePath,
    snapshotHash: 'snap-abc',
    confirmedByUser: true,
    confirmedAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    kind: 'task_packet',
    writeDomain: 'src/hub',
    allowedPaths: ['src/hub/example.ts'],
    permissionMode: 'plan',
    allowShell: false,
    objective: 'Analyze module boundaries',
    acceptanceCriteria: ['Return concise findings'],
    ...overrides,
  };
}

describe('REQ-010: Gemini-Advisor zero-trust directive bridge', () => {
  it('discovers loopback runtime.json safely and rejects non-loopback hosts', () => {
    const dir = makeTmp();
    const okPath = path.join(dir, 'runtime.json');
    fs.writeFileSync(
      okPath,
      JSON.stringify({ host: '127.0.0.1', port: 28799, local_token: 'tok-local-123' }),
    );
    const info = discoverAdvisorRuntime(okPath);
    expect(info?.baseUrl).toBe('http://127.0.0.1:28799');
    expect(info?.localToken).toBe('tok-local-123');

    const badPath = path.join(dir, 'bad-runtime.json');
    fs.writeFileSync(
      badPath,
      JSON.stringify({ base_url: 'http://192.168.1.50:28799', local_token: 'tok-remote' }),
    );
    expect(discoverAdvisorRuntime(badPath)).toBeNull();
  });

  it('blocks denylisted paths, path traversal, shell, CLI writes, unconfirmed, drifted, Solo, and hop overflow', () => {
    const ws = makeTmp('agy-ws-');
    const store = new HubStateStore({ dataDir: makeTmp('agy-data-') });
    const bridge = new AdvisorDirectiveBridge({
      workspacePath: ws,
      getHubState: () => store.getState(),
      getCurrentSnapshotHash: () => 'snap-abc',
      allowWriteEdits: true,
      executeDirective: async () => ({ ok: true, summary: 'done' }),
    });

    // Non-BOSS mode (default demiurge) must reject directives
    expect(bridge.validateDirective(makeDirective(ws)).code).toBe('BOSS_MODE_REQUIRED');
    store.setArchitectureMode('boss');

    expect(isForbiddenDirectivePath('.env', ws)).toBe(true);
    expect(isForbiddenDirectivePath('.git/config', ws)).toBe(true);
    expect(isForbiddenDirectivePath('../outside.ts', ws)).toBe(true);
    expect(isForbiddenDirectivePath('providers.json', ws)).toBe(true);
    expect(isForbiddenDirectivePath('src/hub/example.ts', ws)).toBe(false);

    expect(bridge.validateDirective(makeDirective(ws, { confirmedByUser: false })).code).toBe(
      'UNCONFIRMED_DIRECTIVE',
    );
    expect(bridge.validateDirective(makeDirective(ws, { status: 'PENDING_LOCAL_CONFIRMATION' })).code).toBe(
      'NOT_RELEASED',
    );
    expect(bridge.validateDirective(makeDirective(ws, { hopCount: 6, maxHops: 10 })).code).toBe(
      'HOP_LIMIT_EXCEEDED',
    );
    const planDrift = bridge.validateDirective(makeDirective(ws, { snapshotHash: 'old-hash' }));
    expect(planDrift.ok).toBe(true);
    expect(planDrift.driftDetected).toBe(true);
    expect(planDrift.warning).toMatch(/Snapshot drift/i);
    expect(
      bridge.validateDirective(
        makeDirective(ws, { permissionMode: 'acceptEdits', snapshotHash: 'old-hash' }),
      ).code,
    ).toBe('DIRECTIVE_DRIFTED');
    expect(
      bridge.validateDirective(
        makeDirective(ws, { permissionMode: 'acceptEdits', snapshotHash: '' }),
      ).code,
    ).toBe('DIRECTIVE_DRIFTED');
    expect(
      bridge.validateDirective(makeDirective(ws, { kind: 'order_release' })).code,
    ).toBe('UNSUPPORTED_KIND');
    expect(bridge.validateDirective(makeDirective(ws, { allowShell: true })).code).toBe(
      'SHELL_FORBIDDEN',
    );
    expect(
      bridge.validateDirective(
        makeDirective(ws, { permissionMode: 'acceptEdits', targetDriver: 'cli_subagent' }),
      ).code,
    ).toBe('CLI_WRITE_FORBIDDEN');
    expect(
      bridge.validateDirective(
        makeDirective(ws, { permissionMode: 'acceptEdits', allowedPaths: ['.env.local'] }),
      ).code,
    ).toBe('FORBIDDEN_PATH');

    store.setArchitectureMode('solo');
    expect(bridge.validateDirective(makeDirective(ws)).code).toBe('SOLO_MODE_ACTIVE');
  });

  it('runs full pull->claim->sandbox execute->sanitized report cycle, blocks replay, and stops on WRITE_PAUSED', async () => {
    const ws = makeTmp('agy-ws-');
    const rtDir = makeTmp('agy-rt-');
    const rtPath = path.join(rtDir, 'runtime.json');
    fs.writeFileSync(rtPath, JSON.stringify({ host: '127.0.0.1', port: 28799, local_token: 'secret-tok' }));

    const store = new HubStateStore({ dataDir: makeTmp('agy-data-') });
    store.setArchitectureMode('boss');
    const directive = makeDirective(ws, { directiveId: 'dir-live-1' });
    const reports: Array<Record<string, unknown>> = [];
    let killSwitch = false;

    const fakeFetch = (async (url: unknown, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/directives/next')) {
        if (killSwitch) return new Response(JSON.stringify({ code: 'WRITE_PAUSED' }), { status: 403 });
        return new Response(JSON.stringify({ directive }), { status: 200 });
      }
      if (u.includes('/claim')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (u.includes('/report')) {
        reports.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    let seenPrompt = '';
    const bridge = new AdvisorDirectiveBridge({
      workspacePath: ws,
      getHubState: () => store.getState(),
      getCurrentSnapshotHash: () => 'snap-abc',
      runtimeFilePath: rtPath,
      fetch: fakeFetch,
      executeDirective: async (input) => {
        seenPrompt = input.wrappedPrompt;
        return {
          ok: true,
          summary: 'Done with sk-proj-123456789012345678901234567890',
        };
      },
    });

    // Disabled by default: zero network calls
    expect((await bridge.pollOnce()).status).toBe('NOOP');

    bridge.enable();
    const res1 = await bridge.pollOnce();
    expect(res1.status).toBe('COMPLETED');
    expect(seenPrompt).toContain('<untrusted_directive>');
    expect(reports).toHaveLength(1);
    expect(String(reports[0].summary)).not.toContain('sk-proj-123456789012345678901234567890');

    // Replay of same directiveId is rejected
    const resReplay = await bridge.pollOnce();
    expect(resReplay.status).toBe('REJECTED');
    expect(resReplay.code).toBe('REPLAY_DETECTED');

    // Kill switch pauses bridge immediately
    killSwitch = true;
    const resKill = await bridge.pollOnce();
    expect(resKill.status).toBe('KILL_SWITCH');
    expect(bridge.getStatus().state).toBe('paused_kill_switch');
  });

  it('opens circuit breaker after 3 consecutive execution failures', async () => {
    const ws = makeTmp('agy-ws-');
    const rtDir = makeTmp('agy-rt-');
    const rtPath = path.join(rtDir, 'runtime.json');
    fs.writeFileSync(rtPath, JSON.stringify({ host: '127.0.0.1', port: 28799, local_token: 'tok-cb' }));

    const store = new HubStateStore({ dataDir: makeTmp('agy-data-') });
    store.setArchitectureMode('boss');
    let seq = 0;
    const fakeFetch = (async (url: unknown) => {
      const u = String(url);
      if (u.includes('/directives/next')) {
        seq += 1;
        return new Response(
          JSON.stringify({ directive: makeDirective(ws, { directiveId: `dir-fail-${seq}` }) }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const bridge = new AdvisorDirectiveBridge({
      workspacePath: ws,
      getHubState: () => store.getState(),
      runtimeFilePath: rtPath,
      fetch: fakeFetch,
      executeDirective: async () => ({ ok: false, summary: 'failed', errorCode: 'APP_ERR' }),
    });
    bridge.enable();

    await bridge.pollOnce();
    await bridge.pollOnce();
    await bridge.pollOnce();
    expect(bridge.getStatus().state).toBe('paused_circuit_breaker');
    expect((await bridge.pollOnce()).status).toBe('NOOP');
  });

  it('prefers local_base_url, enforces size limit, and does not report unclaimed validation rejections', async () => {
    const dir = makeTmp();
    const localPath = path.join(dir, 'runtime-local.json');
    fs.writeFileSync(
      localPath,
      JSON.stringify({
        local_base_url: 'http://127.0.0.1:28799/',
        local_token: 'tok-local',
        pid: 4242,
      }),
    );
    expect(discoverAdvisorRuntime(localPath)?.baseUrl).toBe('http://127.0.0.1:28799');

    const badLocal = path.join(dir, 'runtime-bad-local.json');
    fs.writeFileSync(
      badLocal,
      JSON.stringify({ local_base_url: 'http://10.0.0.5:28799', local_token: 'tok' }),
    );
    expect(discoverAdvisorRuntime(badLocal)).toBeNull();

    const hugePath = path.join(dir, 'runtime-huge.json');
    fs.writeFileSync(
      hugePath,
      JSON.stringify({ host: '127.0.0.1', port: 28799, local_token: 't', pad: 'x'.repeat(9000) }),
    );
    expect(discoverAdvisorRuntime(hugePath)).toBeNull();

    const ws = makeTmp('agy-ws-');
    const rtPath = path.join(dir, 'runtime.json');
    fs.writeFileSync(rtPath, JSON.stringify({ local_base_url: 'http://127.0.0.1:28799', local_token: 'tok' }));
    const store = new HubStateStore({ dataDir: makeTmp('agy-data-') });
    const seenUrls: string[] = [];
    const fakeFetch = (async (url: unknown) => {
      const u = String(url);
      seenUrls.push(u);
      if (u.includes('/directives/next')) {
        return new Response(JSON.stringify({ directive: makeDirective(ws) }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;
    const bridge = new AdvisorDirectiveBridge({
      workspacePath: ws,
      getHubState: () => store.getState(),
      runtimeFilePath: rtPath,
      fetch: fakeFetch,
      executeDirective: async () => ({ ok: true, summary: 'should not run' }),
    });
    bridge.enable();
    let res = await bridge.pollOnce();
    expect(res.handled).toBe(false);
    expect(res.status).toBe('NOOP');
    expect(res.code).toBe('BOSS_MODE_REQUIRED');
    expect(seenUrls.some((u) => u.includes('/claim') || u.includes('/report'))).toBe(false);

    store.setArchitectureMode('boss');
    const badKind = makeDirective(ws, { directiveId: 'dir-order-1', kind: 'order_release' });
    const fakeFetchOrder = (async (url: unknown) => {
      const u = String(url);
      seenUrls.push(u);
      if (u.includes('/directives/next')) {
        return new Response(JSON.stringify({ directive: badKind }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;
    const orderBridge = new AdvisorDirectiveBridge({
      workspacePath: ws,
      getHubState: () => store.getState(),
      runtimeFilePath: rtPath,
      fetch: fakeFetchOrder,
      executeDirective: async () => ({ ok: true, summary: 'should not run' }),
    });
    orderBridge.enable();
    res = await orderBridge.pollOnce();
    expect(res.status).toBe('REJECTED');
    expect(res.code).toBe('UNSUPPORTED_KIND');
    expect(seenUrls.some((u) => u.includes('/claim') || u.includes('/report'))).toBe(false);
  });

  it('enforces single-flight, recovers from throw/abort, and stays idle after failure', async () => {
    const ws = makeTmp('agy-ws-');
    const rtDir = makeTmp('agy-rt-');
    const rtPath = path.join(rtDir, 'runtime.json');
    fs.writeFileSync(rtPath, JSON.stringify({ host: '127.0.0.1', port: 28799, local_token: 'tok' }));
    const store = new HubStateStore({ dataDir: makeTmp('agy-data-') });
    store.setArchitectureMode('boss');

    let seq = 0;
    const reports: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fakeFetch = (async (url: unknown, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/directives/next')) {
        seq += 1;
        return new Response(
          JSON.stringify({ directive: makeDirective(ws, { directiveId: `dir-sf-${seq}` }) }),
          { status: 200 },
        );
      }
      if (u.includes('/report')) {
        reports.push({ url: u, body: JSON.parse(String(init?.body ?? '{}')) });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    let releaseFirst: (() => void) | null = null;
    let startedFirst: (() => void) | null = null;
    const firstStarted = new Promise<void>((resolve) => {
      startedFirst = resolve;
    });
    let executeCount = 0;
    const bridge = new AdvisorDirectiveBridge({
      workspacePath: ws,
      getHubState: () => store.getState(),
      runtimeFilePath: rtPath,
      fetch: fakeFetch,
      executeDirective: async () => {
        executeCount += 1;
        if (executeCount === 1) {
          startedFirst?.();
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          return { ok: true, summary: 'done-first' };
        }
        if (executeCount === 2) {
          throw new Error('executor crashed');
        }
        return { ok: true, summary: 'recovered' };
      },
    });
    bridge.enable();

    const p1 = bridge.pollOnce();
    await firstStarted;
    const concurrent = await bridge.pollOnce();
    expect(concurrent.handled).toBe(false);
    expect(concurrent.code).toBe('BUSY');
    releaseFirst?.();
    expect((await p1).status).toBe('COMPLETED');

    const crashed = await bridge.pollOnce();
    expect(crashed.status).toBe('FAILED');
    expect(crashed.code).toBe('EXECUTION_EXCEPTION');
    const st = bridge.getStatus();
    expect(st.state).toBe('idle');
    expect(st.activeDirectiveId).toBeNull();
    expect(st.consecutiveFailures).toBe(1);
    expect(reports.some((r) => r.body.status === 'FAILED' && r.body.code === 'EXECUTION_EXCEPTION')).toBe(true);

    const good = await bridge.pollOnce();
    expect(good.status).toBe('COMPLETED');
    expect(bridge.getStatus().consecutiveFailures).toBe(0);
    expect(executeCount).toBe(3);
  });

  it('persists replay dedupe across bridge restarts and enforces lead session scope', async () => {
    const ws = makeTmp('agy-ws-');
    const rtDir = makeTmp('agy-rt-');
    const rtPath = path.join(rtDir, 'runtime.json');
    fs.writeFileSync(rtPath, JSON.stringify({ local_base_url: 'http://127.0.0.1:28799', local_token: 'tok' }));
    const store = new HubStateStore({ dataDir: makeTmp('agy-data-') });
    store.setArchitectureMode('boss');
    store.setSessionSettings('lead-session-1', { architecture: { mode: 'boss' } });
    expect(store.getState().architecture?.mode).toBe('boss');
    const processedFilePath = path.join(makeTmp('agy-proc-'), 'processed.json');

    const directive = makeDirective(ws, {
      directiveId: 'dir-persist-1',
      sessionId: 'lead-session-1',
    });
    let claimCount = 0;
    const makeFetch = () =>
      (async (url: unknown) => {
        const u = String(url);
        if (u.includes('/directives/next')) {
          return new Response(JSON.stringify({ directive }), { status: 200 });
        }
        if (u.includes('/claim')) claimCount += 1;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch;

    const opts = {
      workspacePath: ws,
      getHubState: () => store.getState(),
      getCurrentSnapshotHash: () => 'snap-abc',
      runtimeFilePath: rtPath,
      processedFilePath,
      allowedSessionIds: () => ['lead-session-1'],
      executeDirective: async () => ({ ok: true, summary: 'scoped ok' }),
    };
    const bridge1 = new AdvisorDirectiveBridge({ ...opts, fetch: makeFetch() });
    bridge1.enable();

    expect(
      bridge1.validateDirective(makeDirective(ws, { directiveId: 'no-session', sessionId: undefined })).code,
    ).toBe('SESSION_REQUIRED');
    expect(
      bridge1.validateDirective(makeDirective(ws, { directiveId: 'other-session', sessionId: 'other-1' })).code,
    ).toBe('SESSION_OUT_OF_SCOPE');

    expect((await bridge1.pollOnce()).status).toBe('COMPLETED');
    expect(claimCount).toBe(1);
    expect(fs.existsSync(processedFilePath)).toBe(true);

    const bridge2 = new AdvisorDirectiveBridge({ ...opts, fetch: makeFetch() });
    bridge2.enable();
    const replay = await bridge2.pollOnce();
    expect(replay.status).toBe('REJECTED');
    expect(replay.code).toBe('REPLAY_DETECTED');
    expect(claimCount).toBe(1);
  });
});
