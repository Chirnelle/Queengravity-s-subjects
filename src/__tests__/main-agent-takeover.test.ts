/**
 * REQ-015 MVP2+ tests — unified MainAgent role, lossless subagent -> main takeover,
 * packet-only mode, bounded compact returns, HTTP routes and read-only HUD strip.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  MAIN_AGENT_MAX_RETURN_TOKENS,
  MAIN_AGENT_MIN_RETURN_TOKENS,
  assertMainAgentPacketDispatchAllowed,
  buildMainAgentCompactReturn,
  createDefaultMainAgentState,
  evaluateMainAgentPermissions,
  listMainAgentCandidates,
  mainAgentOwnerKey,
  planMainAgentTakeover,
  type MainAgentTakeoverRequest,
} from '../hub/mainAgent';
import {
  CONTRACT_VERSION,
  ContractViolationError,
  acceptSubagentReport,
  buildSubagentReport,
  parseTaskPacket,
  type SubagentReport,
  type TaskPacket,
} from '../hub/contractV1';
import { HubStateStore } from '../hub/stateStore';
import { createHubRuntime, type HubRuntime } from '../hub/index';
import type { TaskSnapshot, VisibleProviderSummary } from '../hub/types';
import { renderArchitectureBar, renderMainAgentStatus } from '../hud/overviewPanel';

const dirs: string[] = [];
const runtimes: HubRuntime[] = [];

afterEach(async () => {
  for (const rt of runtimes.splice(0)) {
    try { await rt.stop(); } catch { /* ignore */ }
  }
  for (const dir of dirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  vi.restoreAllMocks();
});

async function makeRuntime(env: NodeJS.ProcessEnv = {}): Promise<{ runtime: HubRuntime; dataDir: string }> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-main-agent-'));
  dirs.push(dataDir);
  const runtime = await createHubRuntime({ dataDir, cliReady: true, watch: false, env });
  runtimes.push(runtime);
  return { runtime, dataDir };
}

function hubFetch(port: number, token: string, method: string, pathname: string, body?: unknown): Promise<{ status: number; json: any }> {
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
          ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try { resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) }); } catch { resolve({ status: res.statusCode ?? 0, json: text }); }
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function captureError(fn: () => unknown): ContractViolationError {
  try { fn(); } catch (error) { return error as ContractViolationError; }
  throw new Error('Expected function to throw');
}

function makeProvider(id: string, overrides: Partial<VisibleProviderSummary> = {}): VisibleProviderSummary {
  return {
    id,
    label: id,
    driver: 'cli_subagent',
    quota_driver: 'oauth_credits',
    configured: true,
    models: [{ id: `${id}-model`, context_window: 100000 }],
    thinkingKinds: 'none',
    hasApiKey: false,
    ...overrides,
  };
}

function makeTask(overrides: Partial<TaskSnapshot> = {}): TaskSnapshot {
  const nowIso = new Date().toISOString();
  return {
    taskId: 'task-open',
    tool: 'delegate_heavy_subagent',
    status: 'running',
    provider: 'workbuddy-cn',
    model: 'workbuddy-default',
    sessionId: 'sess-open',
    startedAt: nowIso,
    updatedAt: nowIso,
    logs: [],
    ...overrides,
  };
}

function makePacket(dataDir: string, overrides: Partial<TaskPacket> = {}): TaskPacket {
  return {
    packetId: 'pkt-1',
    title: 'MainAgent takeover task',
    objective: 'Implement the requested change',
    writeDomain: dataDir,
    permissionMode: 'acceptEdits',
    tool: 'delegate_heavy_subagent',
    allowedPaths: ['src/a.ts'],
    inputRefs: [{ kind: 'report', path: 'notes.md', sha256: '0'.repeat(64), bytes: 5, offloaded: false }],
    acceptanceCriteria: ['All checks pass', 'Report via SubagentReport'],
    retry: { envRetries: 2, codeRepairRounds: 2, fallbackOn: ['429'] },
    tier: 'duo',
    contractVersion: CONTRACT_VERSION,
    ...overrides,
  };
}

const trailer = (fields: Record<string, unknown>): string => `<subagent_report>${JSON.stringify(fields)}</subagent_report>`;

describe('REQ-015 MVP2+ MainAgent candidates and takeover', () => {
  it('lists configured non-DeepSeek subagents and annotates unavailable reasons', () => {
    const now = Date.parse('2026-12-20T00:00:00Z');
    const providers = [
      makeProvider('deepseek', { driver: 'api_agent', quota_driver: 'balance_api', models: [{ id: 'deepseek-chat', context_window: 65536 }] }),
      makeProvider('workbuddy-cn'),
      makeProvider('workbuddy-intl', { configured: false }),
      makeProvider('openrouter_free', { driver: 'api_agent', quota_driver: 'rate_limit' }),
      makeProvider('cooled', { driver: 'api_agent', quota_driver: 'rate_limit' }),
    ];
    const list = listMainAgentCandidates({
      providers,
      disabledProviders: ['openrouter_free'],
      cooldowns: { cooled: { until: new Date(now + 60000).toISOString(), reason: 'quota' } },
      currentProviderId: 'workbuddy-cn',
      currentModelId: 'workbuddy-cn-model',
      now,
    });
    expect(list.some((c) => c.providerId === 'deepseek')).toBe(false);
    expect(list.find((c) => c.providerId === 'workbuddy-cn')).toMatchObject({ available: true, isCurrentMain: true, driver: 'cli_subagent' });
    expect(list.find((c) => c.providerId === 'workbuddy-intl')).toMatchObject({ available: false, reason: 'not_configured' });
    expect(list.find((c) => c.providerId === 'openrouter_free')).toMatchObject({ available: false, reason: 'disabled' });
    expect(list.find((c) => c.providerId === 'cooled')).toMatchObject({ available: false, reason: 'cooldown' });
    expect(list[0].available).toBe(true);
  });

  it('promote handoff preserves tasks, session, permissions and transfers write-domain leases atomically', () => {
    const now = 1_790_000_000_000;
    const oldOwner = mainAgentOwnerKey({ providerId: 'deepseek', modelId: 'deepseek-chat' });
    const current = {
      ...createDefaultMainAgentState({ modelId: 'deepseek-chat' }),
      openTasks: [
        {
          taskId: 'task-open', packetId: 'pkt-open', title: 'Finish MVP2', status: 'running',
          providerId: 'workbuddy-cn', modelId: 'workbuddy-default', sessionId: 'sess-sub', writeDomain: 'C:\\repo\\work\\',
        },
      ],
      decisions: ['keep Contract v1'],
      writeDomains: [{ cwd: 'C:/repo/work', lockOwner: oldOwner, state: 'held' as const }],
      permissions: { mode: 'acceptEdits' as const, grantedPaths: ['C:/repo'], bypassReauthorized: false },
    };
    const providers = [makeProvider('workbuddy-cn', { models: [{ id: 'workbuddy-default', context_window: 200000 }] })];
    const nowIso = new Date(now).toISOString();
    const tasks = [makeTask({ taskId: 'task-open', cwd: 'C:/repo/work', sessionId: 'sess-sub', startedAt: nowIso, updatedAt: nowIso })];
    const result = planMainAgentTakeover({
      current,
      request: {
        action: 'promote',
        target: { providerId: 'workbuddy-cn', modelId: 'workbuddy-default', sessionId: 'sess-sub', prompt: 'resume task-open' },
        reauthorizeBypass: false,
        compactedSummary: 'Phase 1 done; next finish tests',
        decisions: ['use packet_only'],
        sessionSnapshot: { sessionId: 'sess-sub', prompt: 'resume task-open' },
      },
      providers, tasks, env: {}, now,
    });
    const owner = 'main:workbuddy-cn:workbuddy-default';
    expect(result.handoff).toMatchObject({
      action: 'promote', fromRole: 'subagent', toRole: 'main', contractVersion: CONTRACT_VERSION,
      soloGuard: { active: false, architectureMode: 'demiurge' },
      deepseekGuard: { passed: true, previousMainForbiddenAsSubagent: true, targetForbidden: false },
    });
    expect(result.handoff.from.providerId).toBe('deepseek');
    expect(result.handoff.to).toMatchObject({ role: 'main', providerId: 'workbuddy-cn', modelId: 'workbuddy-default', sessionId: 'sess-sub' });
    expect(result.handoff.previousMain.dispatchableAsSubagent).toBe(false);
    expect(result.handoff.openPackets).toEqual([
      expect.objectContaining({ taskId: 'task-open', packetId: 'pkt-open', sessionId: 'sess-sub', writeDomain: 'C:/repo/work' }),
    ]);
    expect(result.handoff.sessionSnapshot).toMatchObject({
      providerId: 'workbuddy-cn', modelId: 'workbuddy-default', sessionId: 'sess-sub', cwd: 'C:/repo/work', prompt: 'resume task-open',
    });
    expect(result.handoff.permissions.mode).toBe('acceptEdits');
    expect(result.handoff.permissions.bypassReauthorized).toBe(false);
    expect(result.handoff.permissions.grantedPaths).toEqual(expect.arrayContaining(['C:/repo', 'C:/repo/work']));
    expect(result.handoff.writeDomains).toEqual([{ cwd: 'C:/repo/work', lockOwner: owner, state: 'held', previousOwner: oldOwner, transferredAt: now }]);
    expect(result.handoff.lockTransitions).toEqual([
      { cwd: 'C:/repo/work', fromOwner: oldOwner, toOwner: owner, steps: ['freeze', 'release', 'reacquire'] },
    ]);
    expect(result.handoff.quotaContext).toEqual({ cooldowns: [] });
    expect(result.nextState).toMatchObject({
      operatingMode: 'direct',
      active: { role: 'main', providerId: 'workbuddy-cn', modelId: 'workbuddy-default', driver: 'cli_subagent', sessionId: 'sess-sub', cwd: 'C:/repo/work' },
      standby: { dispatchableAsSubagent: false, identity: expect.objectContaining({ providerId: 'deepseek', role: 'standby' }) },
      handoffCount: 1, lastHandoffAt: now,
    });
    expect(result.nextState.sessionSnapshot).toMatchObject({ providerId: 'workbuddy-cn', modelId: 'workbuddy-default', sessionId: 'sess-sub' });
    expect(result.nextState.openTasks).toHaveLength(1);
    expect(result.nextState.decisions).toEqual(['keep Contract v1', 'use packet_only']);
    expect(result.nextState.compactedSummary).toContain('Phase 1 done');
    expect(result.nextState.compactedTokens).toBeLessThanOrEqual(result.nextState.maxReturnTokens);
    expect(result.nextState.lastHandoff).toMatchObject({
      action: 'promote', fromProviderId: 'deepseek', toProviderId: 'workbuddy-cn', toModelId: 'workbuddy-default',
      openTaskIds: ['task-open'], writeDomains: ['C:/repo/work'], permissionMode: 'acceptEdits',
      soloGuardActive: false, deepseekGuardPassed: true,
    });
  });

  it('switch handoff never escalates permissions and downgrades bypass without explicit re-auth', () => {
    const providers = [makeProvider('workbuddy-cn'), makeProvider('workbuddy-intl')];
    const base = createDefaultMainAgentState({ modelId: 'deepseek-chat' });
    const req = (providerId: string, extra: Partial<MainAgentTakeoverRequest> = {}): MainAgentTakeoverRequest => ({
      action: 'switch', target: { providerId }, reauthorizeBypass: false, compactedSummary: '', decisions: [], ...extra,
    });
    const escalate = captureError(() =>
      planMainAgentTakeover({
        current: { ...base, permissions: { mode: 'default', grantedPaths: ['C:/repo'], bypassReauthorized: false } },
        request: req('workbuddy-cn', { permissions: { mode: 'acceptEdits' } }), providers, env: {}, now: 1,
      }),
    );
    expect({ code: escalate.code, status: escalate.status }).toEqual({ code: 'PERMISSION_ESCALATION_FORBIDDEN', status: 403 });
    const pathEscalation = captureError(() =>
      planMainAgentTakeover({
        current: { ...base, permissions: { mode: 'acceptEdits', grantedPaths: ['C:/repo'], bypassReauthorized: false } },
        request: req('workbuddy-cn', { permissions: { grantedPaths: ['C:/repo', 'C:/other'] } }), providers, env: {}, now: 1,
      }),
    );
    expect({ code: pathEscalation.code, status: pathEscalation.status }).toEqual({ code: 'PERMISSION_ESCALATION_FORBIDDEN', status: 403 });
    const downgraded = planMainAgentTakeover({
      current: { ...base, permissions: { mode: 'bypassPermissions', grantedPaths: ['C:/repo'], bypassReauthorized: true } },
      request: req('workbuddy-cn'), providers, env: {}, now: 1,
    });
    expect(downgraded.handoff.action).toBe('switch');
    expect(downgraded.nextState.permissions).toMatchObject({ mode: 'acceptEdits', bypassReauthorized: false });
    const reauth = evaluateMainAgentPermissions({
      current: { mode: 'bypassPermissions', grantedPaths: [], bypassReauthorized: true }, reauthorizeBypass: true,
    });
    expect(reauth.permissions).toMatchObject({ mode: 'bypassPermissions', bypassReauthorized: true });
    const bypassEscalation = captureError(() =>
      evaluateMainAgentPermissions({
        current: { mode: 'acceptEdits', grantedPaths: [], bypassReauthorized: false },
        requested: { mode: 'bypassPermissions' }, reauthorizeBypass: true,
      }),
    );
    expect(bypassEscalation.code).toBe('PERMISSION_ESCALATION_FORBIDDEN');
  });

  it('rejects write-domain lock conflicts, DeepSeek targets, disabled targets, cooldowns and unknown models', () => {
    const providers = [makeProvider('workbuddy-cn'), makeProvider('workbuddy-intl')];
    const base = createDefaultMainAgentState({ modelId: 'deepseek-chat' });
    const req = (providerId: string, modelId?: string): MainAgentTakeoverRequest => ({
      action: 'promote', target: { providerId, ...(modelId ? { modelId } : {}) }, reauthorizeBypass: false, compactedSummary: '', decisions: [],
    });
    const conflict = captureError(() =>
      planMainAgentTakeover({
        current: { ...base, writeDomains: [{ cwd: 'C:/repo', lockOwner: 'main:workbuddy-intl:workbuddy-intl-model', state: 'held' }] },
        request: req('workbuddy-cn'), providers, env: {}, now: 1,
      }),
    );
    expect({ code: conflict.code, status: conflict.status }).toEqual({ code: 'WRITE_DOMAIN_LOCK_CONFLICT', status: 409 });
    const checks: Array<{ err: ContractViolationError; code: string }> = [];
    checks.push({
      err: captureError(() => planMainAgentTakeover({ current: base, request: req('deepseek'), providers, env: {}, now: 1 })),
      code: 'DEEPSEEK_SUBAGENT_FORBIDDEN',
    });
    checks.push({
      err: captureError(() =>
        planMainAgentTakeover({ current: base, request: req('workbuddy-cn'), providers, disabledProviders: ['workbuddy-cn'], env: {}, now: 1 }),
      ),
      code: 'MAIN_AGENT_TARGET_UNAVAILABLE',
    });
    checks.push({
      err: captureError(() =>
        planMainAgentTakeover({
          current: base, request: req('workbuddy-cn'), providers,
          cooldowns: { 'workbuddy-cn': { until: new Date(9999, 0, 1).toISOString(), reason: 'quota' } }, env: {}, now: 1,
        }),
      ),
      code: 'MAIN_AGENT_TARGET_UNAVAILABLE',
    });
    for (const check of checks) {
      expect({ code: check.err.code, status: check.err.status }).toEqual({ code: check.code, status: 422 });
    }
    const unknownModel = captureError(() =>
      planMainAgentTakeover({ current: base, request: req('workbuddy-cn', 'missing-model'), providers, env: {}, now: 1 }),
    );
    expect(unknownModel.code).toBe('MAIN_AGENT_TARGET_MODEL_UNAVAILABLE');
  });

  it('records Solo guard on handoff and blocks dispatch for Solo/DeepSeek packets', () => {
    const res = planMainAgentTakeover({
      current: createDefaultMainAgentState({ modelId: 'deepseek-chat' }),
      request: { action: 'promote', target: { providerId: 'workbuddy-cn' }, reauthorizeBypass: false, compactedSummary: '', decisions: [] },
      providers: [makeProvider('workbuddy-cn')], env: { AGY_SOLO: '1' }, now: 1,
    });
    expect(res.handoff.soloGuard).toEqual({ active: true, architectureMode: 'demiurge' });
    expect(res.nextState.lastHandoff?.soloGuardActive).toBe(true);
    expect(res.handoff.contractVersion).toBe(CONTRACT_VERSION);
    const solo = captureError(() =>
      assertMainAgentPacketDispatchAllowed(makePacket('C:/repo'), { env: { AGY_SOLO: '1' }, mainAgentState: res.nextState }),
    );
    expect({ code: solo.code, status: solo.status }).toEqual({ code: 'SOLO_MODE_ACTIVE', status: 409 });
    const ds = captureError(() =>
      assertMainAgentPacketDispatchAllowed(makePacket('C:/repo', { engine: 'deepseek' }), { env: {}, mainAgentState: res.nextState }),
    );
    expect({ code: ds.code, status: ds.status }).toEqual({ code: 'DEEPSEEK_SUBAGENT_FORBIDDEN', status: 422 });
  });

  it('builds bounded, sanitized compact returns with token caps and failure next actions', () => {
    const secret = ['sk', 'abcdefghijklmnopqrstuvwxyz', '0123456789'].join('-');
    const raw = `${secret}\n${'verbose output line\n'.repeat(200)}`;
    const report: SubagentReport = {
      packetId: 'pkt-1', taskId: 'task-1', sessionId: 'sess-1', status: 'completed', summary: raw,
      changedPaths: ['src/a.ts'], diffHash: 'a'.repeat(64),
      artifacts: [{ kind: 'log', path: 'artifacts/task-1/pkt-1/stdout.log', sha256: 'b'.repeat(64), bytes: 123, offloaded: true }],
      tokens: { input: 10, output: 20 }, contractVersion: CONTRACT_VERSION,
    };
    const compact = buildMainAgentCompactReturn({
      report, acceptance: { accepted: true, reasons: ['ok'] }, maxTokens: 64, decisions: [`api_key: ${secret}\r\nnext line`],
    });
    expect(compact).toMatchObject({
      mode: 'packet_only', contractVersion: CONTRACT_VERSION, packetId: 'pkt-1', taskId: 'task-1', sessionId: 'sess-1',
      status: 'completed', accepted: true, reasons: ['ok'], truncated: true, maxTokens: 64,
      changedPaths: ['src/a.ts'], diffHash: 'a'.repeat(64), tokens: { input: 10, output: 20 }, nextAction: 'done',
    });
    expect(compact.summary).not.toContain(secret);
    expect(compact.summary.length).toBeLessThan(raw.length);
    expect(compact.tokenEstimate).toBeGreaterThan(0);
    expect(compact.tokenEstimate).toBeLessThanOrEqual(64);
    expect(compact.artifacts).toHaveLength(1);
    expect(compact.decisions?.[0]).not.toContain(secret);
    expect(compact.decisions?.[0]).not.toContain('\n');
    const failed = buildMainAgentCompactReturn({
      report: { ...report, status: 'failed', failure: { code: 'E_FAIL', kind: 'api/network', terminal: true, retryable: false } },
      acceptance: { accepted: false, reasons: ['failed'] }, maxTokens: 999_999,
    });
    expect(failed.nextAction).toBe('escalate');
    expect(failed.maxTokens).toBe(MAIN_AGENT_MAX_RETURN_TOKENS);
    expect(failed.failure).toEqual({ code: 'E_FAIL', kind: 'api/network', terminal: true, retryable: false });
    expect(buildMainAgentCompactReturn({ report, maxTokens: 1 }).maxTokens).toBe(MAIN_AGENT_MIN_RETURN_TOKENS);
  });
});

describe('REQ-015 MVP2+ MainAgent HTTP, store and HUD integration', () => {
  it('switches to packet_only, blocks legacy delegation and returns bounded compact result', async () => {
    const { runtime, dataDir } = await makeRuntime();
    expect((await hubFetch(runtime.port, '', 'GET', '/_hub/main-agent')).status).toBe(401);
    const initial = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/main-agent');
    expect(initial.status).toBe(200);
    expect(initial.json.mainAgent.state.operatingMode).toBe('direct');
    expect(initial.json.mainAgent.state.active).toMatchObject({ providerId: 'deepseek', role: 'main' });
    expect(initial.json.mainAgent.candidates.some((c: any) => c.providerId === 'deepseek')).toBe(false);
    expect(initial.json.mainAgent.candidates.some((c: any) => c.providerId === 'workbuddy-cn' && c.available)).toBe(true);
    expect((await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/state')).json.mainAgent?.state?.operatingMode).toBe('direct');

    const badMode = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/main-agent/mode', { operatingMode: 'chaos' });
    expect(badMode.status).toBe(400);
    expect(badMode.json.code).toBe('invalid_main_agent_mode');
    const modeRes = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/main-agent/mode', { operatingMode: 'packet_only', maxReturnTokens: 128 });
    expect(modeRes.status).toBe(200);
    expect(modeRes.json.operatingMode).toBe('packet_only');
    expect(modeRes.json.mainAgent.state).toMatchObject({ operatingMode: 'packet_only', maxReturnTokens: 128 });
    expect(runtime.store.getState().mainAgent?.operatingMode).toBe('packet_only');

    const legacySpy = vi.spyOn(runtime.tasks, 'runDelegate').mockResolvedValue({ taskId: 't-legacy', text: 'raw', tokens: { input: 1, output: 1 } } as any);
    const legacy = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/delegate', { prompt: 'hello' });
    expect(legacy.status).toBe(400);
    expect(legacy.json.code).toBe('MAIN_AGENT_PACKET_REQUIRED');
    expect(legacySpy).not.toHaveBeenCalled();
    legacySpy.mockRestore();

    // Mocked worker returns no changedPaths; the packet explicitly opts into a zero-change completion.
    const packet = makePacket(dataDir, { packetId: 'pkt-compact', allowNoChanges: true });
    const text = `secret-free output\n${'verbose output\n'.repeat(200)}\n${trailer({ status: 'completed', summary: 'x'.repeat(4000) })}`;
    const spy = vi.spyOn(runtime.tasks, 'runDelegate').mockResolvedValue({
      taskId: 'task-compact', sessionId: 'sess-compact', text, provider: 'workbuddy-cn', model: 'workbuddy-default',
      spent: '0', tokens: { input: 12, output: 7 },
    } as any);
    const res = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/delegate', { packet });
    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(res.json.ok).toBe(true);
    expect(res.json.taskId).toBe('task-compact');
    expect(res.json.report).toBeUndefined();
    expect(res.json.contract).toMatchObject({ version: CONTRACT_VERSION, accepted: true });
    expect(res.json.mainAgent).toMatchObject({
      mode: 'packet_only', packetId: 'pkt-compact', taskId: 'task-compact', accepted: true, maxTokens: 128, truncated: true, nextAction: 'done',
    });
    expect(res.json.mainAgent.tokenEstimate).toBeLessThanOrEqual(128);
    expect(res.json.text).toBe(res.json.mainAgent.summary);
    expect(res.json.text.length).toBeLessThan(2000);
  });

  it('promotes a subagent over HTTP with lossless handoff, persists state and enforces target guards', async () => {
    const { runtime, dataDir } = await makeRuntime();
    const normalizedDataDir = dataDir.replace(/\\/g, '/').replace(/\/+$/, '');
    const nowIso = new Date().toISOString();
    runtime.store.upsertTask(makeTask({ taskId: 'task-open', cwd: dataDir, sessionId: 'sess-open', startedAt: nowIso, updatedAt: nowIso }));
    const res = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/main-agent/takeover', {
      action: 'promote',
      target: { providerId: 'workbuddy-cn', modelId: 'workbuddy-default' },
      sessionSnapshot: { sessionId: 'sess-open', prompt: 'resume from checkpoint' },
      compactedSummary: 'half done',
      decisions: ['keep packet_only'],
    });
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.action).toBe('promote');
    expect(res.json.handoff).toMatchObject({ fromRole: 'subagent', toRole: 'main' });
    expect(res.json.handoff.openPackets).toEqual([
      expect.objectContaining({ taskId: 'task-open', sessionId: 'sess-open', writeDomain: normalizedDataDir }),
    ]);
    expect(res.json.handoff.sessionSnapshot).toMatchObject({ providerId: 'workbuddy-cn', modelId: 'workbuddy-default', sessionId: 'sess-open' });
    expect(res.json.handoff.permissions.mode).toBe('acceptEdits');
    expect(res.json.handoff.writeDomains).toEqual([
      expect.objectContaining({ cwd: normalizedDataDir, lockOwner: 'main:workbuddy-cn:workbuddy-default', state: 'held' }),
    ]);
    expect(String(res.json.handoff.writeDomains[0].previousOwner)).toContain('main:deepseek:');
    expect(res.json.handoff.lockTransitions).toEqual([
      expect.objectContaining({ cwd: normalizedDataDir, steps: ['freeze', 'release', 'reacquire'] }),
    ]);
    expect(res.json.state.mainAgent.active).toMatchObject({
      role: 'main', providerId: 'workbuddy-cn', modelId: 'workbuddy-default', sessionId: 'sess-open',
    });
    expect(res.json.state.mainAgent.standby).toMatchObject({
      dispatchableAsSubagent: false, identity: expect.objectContaining({ providerId: 'deepseek', role: 'standby' }),
    });
    expect(res.json.mainAgent.state.handoffCount).toBe(1);
    expect(res.json.mainAgent.state.lastHandoff).toMatchObject({
      fromProviderId: 'deepseek', toProviderId: 'workbuddy-cn', openTaskIds: ['task-open'], soloGuardActive: false, deepseekGuardPassed: true,
    });

    const snapshot = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/state');
    expect(snapshot.json.state.mainAgent.active.providerId).toBe('workbuddy-cn');
    expect(snapshot.json.mainAgent.state.active.providerId).toBe('workbuddy-cn');
    const reloaded = new HubStateStore({ dataDir, cliReady: true, watch: false, env: {} as NodeJS.ProcessEnv });
    const persisted = reloaded.getMainAgentState();
    expect(persisted.handoffCount).toBe(1);
    expect(persisted.active).toMatchObject({ providerId: 'workbuddy-cn', sessionId: 'sess-open' });
    expect(persisted.openTasks).toEqual([
      expect.objectContaining({ taskId: 'task-open', sessionId: 'sess-open', writeDomain: normalizedDataDir }),
    ]);

    const deepseek = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/main-agent/takeover', { target: { providerId: 'deepseek' } });
    expect(deepseek.status).toBe(422);
    expect(deepseek.json.error).toBe('DEEPSEEK_SUBAGENT_FORBIDDEN');
    runtime.store.setProviderDisabled('workbuddy-intl', true);
    const disabled = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/main-agent/takeover', { target: { providerId: 'workbuddy-intl' } });
    expect(disabled.status).toBe(422);
    expect(disabled.json.error).toBe('MAIN_AGENT_TARGET_UNAVAILABLE');
    const badPayload = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/main-agent/takeover', { action: 'nope' });
    expect(badPayload.status).toBe(400);
    expect(badPayload.json.error).toBe('INVALID_MAIN_AGENT_ACTION');
  });

  it('exposes compact-return endpoint and keeps Solo guard blocking dispatch before/after takeover', async () => {
    const { runtime, dataDir } = await makeRuntime({ AGY_SOLO: '1' });
    const initial = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/main-agent');
    expect(initial.json.mainAgent.soloGuard).toMatchObject({ active: true, architectureMode: 'demiurge' });
    const packet = makePacket(dataDir, { packetId: 'pkt-solo' });
    const spy = vi.spyOn(runtime.tasks, 'runDelegate').mockResolvedValue({ taskId: 'x', text: 'x', tokens: { input: 1, output: 1 } } as any);
    const blocked = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/delegate', { packet });
    expect(blocked.status).toBe(409);
    expect(blocked.json.code).toBe('SOLO_MODE_ACTIVE');
    expect(spy).not.toHaveBeenCalled();
    const takeover = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/main-agent/takeover', { target: { providerId: 'workbuddy-cn' } });
    expect(takeover.status).toBe(200);
    expect(takeover.json.handoff.soloGuard.active).toBe(true);
    const stillBlocked = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/delegate', { packet });
    expect(stillBlocked.status).toBe(409);
    expect(stillBlocked.json.code).toBe('SOLO_MODE_ACTIVE');
    expect(spy).not.toHaveBeenCalled();

    const bad = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/main-agent/compact-return', {});
    expect(bad.status).toBe(400);
    const secret = ['sk', 'abcdefghijklmnopqrstuvwxyz', '0123456789'].join('-');
    const ok = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/main-agent/compact-return', {
      report: {
        packetId: 'p1', taskId: 't1', status: 'completed', summary: `${secret} ${'word '.repeat(500)}`,
        changedPaths: ['src/a.ts'], diffHash: 'a'.repeat(64), artifacts: [], tokens: { input: 2, output: 3 },
        contractVersion: CONTRACT_VERSION,
      },
      acceptance: { accepted: true, reasons: ['ok'] },
      maxTokens: 80,
    });
    expect(ok.status).toBe(200);
    expect(ok.json.mainAgent).toMatchObject({ mode: 'packet_only', accepted: true, nextAction: 'done', maxTokens: 80, truncated: true });
    expect(ok.json.mainAgent.tokenEstimate).toBeLessThanOrEqual(80);
    expect(ok.json.mainAgent.summary).not.toContain(secret);
  });

  it('renders an escaped read-only HUD MainAgent strip only when the snapshot carries one', () => {
    const legacySnapshot: any = { version: 1, cliReady: true, providers: [], tiers: {}, state: {} };
    expect(renderMainAgentStatus(legacySnapshot)).toBe('');
    expect(renderArchitectureBar(legacySnapshot)).not.toContain('agy-hub-main-agent');
    const snapshot: any = {
      mainAgent: {
        activeOwner: 'main:workbuddy-cn:workbuddy-default',
        soloGuard: { active: false, architectureMode: 'demiurge' },
        state: {
          operatingMode: 'packet_only',
          active: { providerId: 'workbuddy-cn', modelId: 'workbuddy-default', label: '<img src=x onerror=alert(1)>' },
          openTasks: [{ taskId: 't1' }], writeDomains: [{ cwd: 'C:/repo' }],
          permissions: { mode: 'acceptEdits' }, handoffCount: 2, compactedTokens: 120, maxReturnTokens: 800,
        },
        candidates: [
          { providerId: 'workbuddy-cn', modelId: 'workbuddy-default', providerLabel: 'WorkBuddy CN', available: true, isCurrentMain: true },
          { providerId: 'workbuddy-intl', modelId: 'workbuddy-default', providerLabel: 'WorkBuddy <INTL>', available: false, reason: 'cooldown' },
        ],
      },
    };
    const html = renderMainAgentStatus(snapshot);
    expect(html).toContain('data-agy-main-agent="true"');
    expect(html).toContain('data-agy-ma-mode="packet_only"');
    expect(html).toContain('data-agy-ma-owner="main:workbuddy-cn:workbuddy-default"');
    expect(html).toContain('data-agy-ma-tasks="1"');
    expect(html).toContain('data-agy-ma-domains="1"');
    expect(html).toContain('data-agy-ma-handoffs="2"');
    expect(html).toContain('ctx 120/800 tok');
    expect(html).toContain('data-agy-ma-available="true"');
    expect(html).toContain('unavailable:cooldown');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('WorkBuddy &lt;INTL&gt;');
    expect(renderArchitectureBar(snapshot)).toContain('data-agy-main-agent="true"');
  });
});

describe('W1-F — write-task zero-change gate and state hardening', () => {
  it('rejects delegate_heavy_subagent reports with no changed files unless allowNoChanges is true', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-main-agent-'));
    dirs.push(dataDir);
    const basePacket = makePacket(dataDir);
    const report = buildSubagentReport({
      packet: basePacket,
      taskId: 'task-zero',
      status: 'completed',
      summary: 'completed without edits',
      changedPaths: [],
      diffHash: '',
    });
    const rejected = acceptSubagentReport(basePacket, report);
    expect(rejected.accepted).toBe(false);
    expect(rejected.reasons).toContain('NO_CHANGES_WRITTEN: write task modified 0 files');

    const parsed = parseTaskPacket({ ...basePacket, allowNoChanges: true });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.packet.allowNoChanges).toBe(true);
    const allowedReport = buildSubagentReport({
      packet: parsed.packet,
      taskId: 'task-zero',
      status: 'completed',
      summary: 'completed without edits',
      changedPaths: [],
      diffHash: '',
    });
    expect(acceptSubagentReport(parsed.packet, allowedReport)).toEqual({ accepted: true, reasons: [] });
  });

  it('auto-prunes 100 expired cooldowns on store boot and setCooldown', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-main-agent-'));
    dirs.push(dataDir);
    const now = Date.now();
    const hubDir = path.join(dataDir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    const cooldowns: Record<string, { until: string | number; reason: string }> = {
      'keep:model': { until: new Date(now + 3_600_000).toISOString(), reason: 'busy' },
    };
    for (let i = 0; i < 100; i += 1) {
      cooldowns[`stale:${i}`] = {
        until: i % 2 === 0 ? new Date(now - 60_000 - i).toISOString() : now - 60_000 - i,
        reason: '429',
      };
    }
    fs.writeFileSync(path.join(hubDir, 'hub-state.json'), JSON.stringify({ version: 1, cooldowns }), 'utf8');
    const store = new HubStateStore({ dataDir, watch: false, cliReady: true, env: {} as NodeJS.ProcessEnv });
    try {
      expect(Object.keys(store.getState().cooldowns)).toEqual(['keep:model']);
      for (let i = 0; i < 100; i += 1) {
        store.getState().cooldowns[`zombie:${i}`] = {
          until: new Date(now - 1_000).toISOString(),
          reason: 'old',
        };
      }
      store.setCooldown('fresh:model', {
        until: new Date(now + 3_600_000).toISOString(),
        reason: '429',
      });
      expect(Object.keys(store.getState().cooldowns).sort()).toEqual(['fresh:model', 'keep:model']);
      expect(store.pruneExpiredCooldowns()).toBe(0);
    } finally {
      store.dispose();
    }
  });

  it('caps persisted task logs at 40 entries and 300 chars per line', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-main-agent-'));
    dirs.push(dataDir);
    const store = new HubStateStore({ dataDir, watch: false, cliReady: true, env: {} as NodeJS.ProcessEnv });
    try {
      const logs = Array.from({ length: 100 }, (_, i) => `${'z'.repeat(500)}LOG-${i}`);
      store.upsertTask(makeTask({ taskId: 'log-cap', logs }));
      const stored = store.getState().tasks.find((t) => t.taskId === 'log-cap')!;
      expect(stored.logs).toHaveLength(40);
      expect(stored.logs.every((line) => line.length <= 300)).toBe(true);
      expect(stored.logs[39].endsWith('LOG-99')).toBe(true);
      for (let i = 0; i < 20; i += 1) {
        store.appendTaskLog('log-cap', `${'w'.repeat(400)}APPEND-${i}`);
      }
      const after = store.getState().tasks.find((t) => t.taskId === 'log-cap')!;
      expect(after.logs).toHaveLength(40);
      expect(after.logs.every((line) => line.length <= 300)).toBe(true);
      expect(after.logs[39].endsWith('APPEND-19')).toBe(true);
    } finally {
      store.dispose();
    }
  });
});
