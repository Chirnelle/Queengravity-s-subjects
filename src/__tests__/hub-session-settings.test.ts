/**
 * REQ-029 — per-session architecture & routing isolation, routing pass-through,
 * HTTP/IPC/MCP session scoping, and lifecycle cleanup.
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHubRuntime } from '../hub/index';
import { HubStateStore } from '../hub/stateStore';
import { buildPlanCandidates, resolveRoutingPlan } from '../hub/routingPlan';
import { evaluateNativeSubagentPolicy, evaluatePolicy } from '../hub/policyGuard';
import {
  MAX_SESSION_ID_LENGTH,
  MAX_SESSION_SETTINGS_ENTRIES,
  SESSION_SETTINGS_TTL_MS,
  normalizeSessionId,
  resolveEffectiveStateForSession,
  type ProviderConfig,
} from '../hub/types';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'agy-req029-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const OLLAMA_PROVIDER: ProviderConfig = {
  id: 'ollama',
  label: 'Ollama',
  driver: 'api_agent',
  quota_driver: 'local_ledger',
  api_format: 'openai',
  base_url: 'http://127.0.0.1:11434/v1',
  api_key_ref: 'env:TEST_LOCAL_KEY',
  category: 'local',
  models: [{ id: 'qwen4', context_window: 32768 }],
};

function writeHub(
  dir: string,
  providers: ProviderConfig[] = [OLLAMA_PROVIDER],
): string {
  const hubDir = path.join(dir, 'hub');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.writeFileSync(path.join(hubDir, 'providers.json'), JSON.stringify({ version: 1, providers }), 'utf8');
  const tiers = {
    free_first: { label: 'Free first', chain: ['ollama:qwen4'], fallback_on: ['rate_limit', 'quota', 'error', 'timeout', 'context'] },
    cheap_workhorse: { label: 'Cheap workhorse', chain: ['ollama:qwen4'], fallback_on: ['rate_limit', 'quota', 'error', 'timeout', 'context'] },
    heavy_cli: { label: 'Heavy CLI', chain: ['ollama:qwen4'], fallback_on: ['rate_limit', 'quota', 'error', 'timeout', 'context'] },
  };
  fs.writeFileSync(path.join(hubDir, 'tiers.json'), JSON.stringify({ version: 1, tiers }), 'utf8');
  return hubDir;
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

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  }
});

describe('REQ-029 — session id normalization and storage lifecycle', () => {
  it('validates session identifiers and rejects reserved/prototype keys', () => {
    expect(normalizeSessionId('  conv-1  ')).toBe('conv-1');
    expect(normalizeSessionId('a'.repeat(MAX_SESSION_ID_LENGTH))).toBe('a'.repeat(MAX_SESSION_ID_LENGTH));
    expect(normalizeSessionId('')).toBeNull();
    expect(normalizeSessionId('   ')).toBeNull();
    expect(normalizeSessionId('a'.repeat(MAX_SESSION_ID_LENGTH + 1))).toBeNull();
    expect(normalizeSessionId('__proto__')).toBeNull();
    expect(normalizeSessionId('constructor')).toBeNull();
    expect(normalizeSessionId('prototype')).toBeNull();
    expect(normalizeSessionId('bad\u0000id')).toBeNull();
    expect(normalizeSessionId(123)).toBeNull();

    const globalState = {
      routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
      architecture: { mode: 'demiurge' },
    } as any;
    expect(resolveEffectiveStateForSession(globalState, 'missing')).toBe(globalState);
    expect(resolveEffectiveStateForSession(globalState, '__proto__')).toBe(globalState);
  });

  it('isolates per-session architecture and routing, persists them, and falls back to global defaults', () => {
    const dir = makeTempDir();
    writeHub(dir);
    let clock = Date.now();
    const store = new HubStateStore({
      dataDir: dir,
      watch: false,
      cliReady: true,
      env: { TEST_LOCAL_KEY: 'local-dummy' } as NodeJS.ProcessEnv,
      now: () => clock,
    });
    expect(store.getState().architecture?.mode).toBe('demiurge');
    expect(store.getState().routing.lockedTarget).toBe('auto');

    store.setSessionSettings('conv-a', {
      architecture: { mode: 'solo' },
      routing: { allowAgentPickEngine: false, lockedTarget: 'ollama:qwen4' },
    });
    store.setSessionSettings('conv-b', {
      architecture: {
        mode: 'custom',
        customRule: {
          allowSubagents: false,
          allowDagOrchestrator: false,
          blindMainAgent: true,
          maxSubagentTurns: 3,
        },
      },
    });

    const effA = store.getEffectiveState('conv-a');
    expect(effA.architecture).toMatchObject({ mode: 'solo', previousNonSoloMode: 'demiurge' });
    expect(effA.routing).toMatchObject({ allowAgentPickEngine: false, lockedTarget: 'ollama:qwen4' });
    const effB = store.getEffectiveState('conv-b');
    expect(effB.architecture?.mode).toBe('custom');
    expect(effB.architecture?.customRule).toMatchObject({
      allowSubagents: false,
      allowDagOrchestrator: false,
      blindMainAgent: true,
      maxSubagentTurns: 3,
    });
    expect(effB.routing).toEqual(store.getState().routing);
    expect(store.getState().architecture?.mode).toBe('demiurge');
    expect(store.getState().routing.lockedTarget).toBe('auto');
    expect(store.getEffectiveState('conv-unknown')).toBe(store.getState());

    const reloaded = new HubStateStore({
      dataDir: dir,
      watch: false,
      cliReady: true,
      env: { TEST_LOCAL_KEY: 'local-dummy' } as NodeJS.ProcessEnv,
      now: () => clock,
    });
    expect(reloaded.getEffectiveState('conv-a').architecture?.mode).toBe('solo');
    expect(reloaded.getEffectiveState('conv-a').routing.lockedTarget).toBe('ollama:qwen4');
    expect(reloaded.getEffectiveState('conv-b').architecture?.customRule?.maxSubagentTurns).toBe(3);

    // Partial update preserves the other scoped field.
    reloaded.setSessionSettings('conv-a', { routing: { lockedTarget: null } });
    expect(reloaded.getEffectiveState('conv-a').architecture?.mode).toBe('solo');
    expect(reloaded.getEffectiveState('conv-a').routing).toMatchObject({
      allowAgentPickEngine: true,
      lockedTarget: 'auto',
    });

    // restorePrevious works within the session without touching global state.
    reloaded.setSessionSettings('conv-c', { architecture: { mode: 'solo' } });
    reloaded.setSessionSettings('conv-c', { architecture: { restorePrevious: true } });
    expect(reloaded.getEffectiveState('conv-c').architecture?.mode).toBe('demiurge');
    expect(reloaded.getState().architecture?.mode).toBe('demiurge');

    reloaded.clearSessionSettings('conv-a');
    expect(reloaded.getSessionSettings('conv-a')).toBeUndefined();
    expect(reloaded.getEffectiveState('conv-a').architecture?.mode).toBe('demiurge');
    expect(reloaded.getEffectiveState('conv-a').routing.lockedTarget).toBe('auto');

    expect(() => reloaded.setSessionSettings('__proto__', { architecture: { mode: 'solo' } })).toThrow();
    expect(() => reloaded.setSessionSettings('x', { architecture: { mode: 'nope' } })).toThrow();
    expect(() => reloaded.setSessionSettings('x', { routing: { lockedTarget: 'unknown-provider:model' } })).toThrow();
    expect(() => reloaded.setSessionSettings('x', {})).toThrow();
    expect(() => reloaded.clearSessionSettings('__proto__')).toThrow();
  });

  it('prunes expired entries and caps the override table by newest updatedAt', () => {
    const dir = makeTempDir();
    writeHub(dir);
    let clock = Date.now();
    const store = new HubStateStore({
      dataDir: dir,
      watch: false,
      cliReady: true,
      env: {} as NodeJS.ProcessEnv,
      now: () => clock,
    });
    for (let i = 0; i < MAX_SESSION_SETTINGS_ENTRIES + 4; i += 1) {
      clock += 10;
      store.setSessionSettings(`sess-${i}`, { architecture: { mode: 'custom' } });
    }
    const entries = store.getState().sessionSettings ?? {};
    expect(Object.keys(entries)).toHaveLength(MAX_SESSION_SETTINGS_ENTRIES);
    expect(store.getSessionSettings('sess-0')).toBeUndefined();
    expect(store.getSessionSettings(`sess-${MAX_SESSION_SETTINGS_ENTRIES + 3}`)).toBeDefined();

    clock += SESSION_SETTINGS_TTL_MS + 1;
    store.setRouting({ allowAgentPickEngine: true });
    expect(store.getState().sessionSettings).toBeUndefined();
  });
});

describe('REQ-029 — routing plan and policy guard session pass-through', () => {
  it('applies session Solo/Custom/lock scopes without affecting other sessions or global defaults', () => {
    const dir = makeTempDir();
    writeHub(dir);
    const store = new HubStateStore({
      dataDir: dir,
      watch: false,
      cliReady: true,
      env: { TEST_LOCAL_KEY: 'local-dummy' } as NodeJS.ProcessEnv,
    });
    store.setSessionSettings('sess-solo', { architecture: { mode: 'solo' } });
    store.setSessionSettings('sess-custom', {
      architecture: { mode: 'custom', customRule: { allowSubagents: false } },
    });
    store.setSessionSettings('sess-lock', {
      routing: { allowAgentPickEngine: false, lockedTarget: 'ollama:qwen4' },
    });
    const state = store.getState();
    const configs = store.getConfigs();
    const visibleProviderIds = new Set(['ollama']);

    const soloPlan = resolveRoutingPlan(
      { channel: 'hub_mcp', tool: 'offload_fast_task', estimatedTokens: 10, visibleProviderIds, sessionId: 'sess-solo' },
      state,
      configs,
    );
    expect(soloPlan.allowed).toBe(false);
    expect(soloPlan.decisionMeta.rejectedCode).toBe('SOLO_MODE_ACTIVE');

    const customPlan = resolveRoutingPlan(
      { channel: 'hub_mcp', tool: 'delegate_heavy_subagent', estimatedTokens: 10, visibleProviderIds, sessionId: 'sess-custom' },
      state,
      configs,
    );
    expect(customPlan.allowed).toBe(false);
    expect(customPlan.decisionMeta.rejectedCode).toBe('ARCHITECTURE_MODE_BLOCKED');

    const lockPlan = resolveRoutingPlan(
      { channel: 'hub_mcp', tool: 'delegate_heavy_subagent', estimatedTokens: 10, visibleProviderIds, sessionId: 'sess-lock' },
      state,
      configs,
    );
    expect(lockPlan.allowed).toBe(true);
    expect(lockPlan.scope).toMatchObject({ source: 'global_lock', target: 'ollama:qwen4' });
    expect(lockPlan.decisionMeta).toMatchObject({ providerId: 'ollama', modelId: 'qwen4' });

    const buildLocked = buildPlanCandidates(
      { channel: 'hub_mcp', tool: 'delegate_heavy_subagent', estimatedTokens: 10, visibleProviderIds, sessionId: 'sess-lock' },
      state,
      configs,
    );
    expect(buildLocked.candidates[0]?.provider).toMatchObject({ id: 'ollama' });
    const buildSolo = buildPlanCandidates(
      { channel: 'hub_mcp', tool: 'offload_fast_task', estimatedTokens: 10, visibleProviderIds, sessionId: 'sess-solo' },
      state,
      configs,
    );
    expect(buildSolo.rejectedCode).toBe('SOLO_MODE_ACTIVE');

    const otherPlan = resolveRoutingPlan(
      { channel: 'hub_mcp', tool: 'delegate_heavy_subagent', estimatedTokens: 10, visibleProviderIds, sessionId: 'sess-other' },
      state,
      configs,
    );
    expect(otherPlan.decisionMeta.rejectedCode).not.toBe('SOLO_MODE_ACTIVE');
    const globalPlan = resolveRoutingPlan(
      { channel: 'hub_mcp', tool: 'delegate_heavy_subagent', estimatedTokens: 10, visibleProviderIds },
      state,
      configs,
    );
    expect(globalPlan.decisionMeta.rejectedCode).not.toBe('SOLO_MODE_ACTIVE');

    const soloPolicy = evaluatePolicy(state, configs, {
      tool: 'delegate_heavy_subagent',
      sessionId: 'sess-solo',
    });
    expect(soloPolicy.allowed).toBe(false);
    expect(soloPolicy.rejectedCode).toBe('SOLO_MODE_ACTIVE');
    const lockPolicy = evaluatePolicy(state, configs, {
      tool: 'delegate_heavy_subagent',
      sessionId: 'sess-lock',
    });
    expect(lockPolicy.allowed).toBe(true);
    expect(lockPolicy).toMatchObject({ providerId: 'ollama', modelId: 'qwen4' });

    const nativeSolo = evaluateNativeSubagentPolicy(state, 'Explore', configs, 'sess-solo');
    expect(nativeSolo.allowed).toBe(false);
    expect(nativeSolo.reason).toBeTruthy();
    const nativeOther = evaluateNativeSubagentPolicy(state, 'Explore', configs, 'sess-other');
    expect(nativeOther.allowed).toBe(true);
  });
});

describe('REQ-029 — HTTP routes with session scope', () => {
  it('reads/writes per-session settings via routing, architecture, session-settings, state and offload guards', async () => {
    const dir = makeTempDir();
    writeHub(dir);
    const runtime = await createHubRuntime({
      dataDir: dir,
      port: 0,
      watch: false,
      cliReady: false,
      env: { TEST_LOCAL_KEY: 'local-dummy' } as NodeJS.ProcessEnv,
      loadCustomModels: () => [],
    });
    try {
      const unauth = await hubFetch(runtime.port, '', 'GET', '/_hub/session-settings');
      expect(unauth.status).toBe(401);

      const list = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/session-settings');
      expect(list.status).toBe(200);
      expect(list.json).toMatchObject({
        ok: true,
        sessions: [],
        defaults: { architecture: { mode: 'demiurge' } },
      });

      const created = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/session-settings', {
        sessionId: 'http-s1',
        architecture: { mode: 'solo' },
        routing: { allowAgentPickEngine: false, lockedTarget: 'ollama:qwen4' },
      });
      expect(created.status).toBe(200);
      expect(created.json).toMatchObject({
        ok: true,
        sessionId: 'http-s1',
        architecture: { mode: 'solo' },
        routing: { allowAgentPickEngine: false, lockedTarget: 'ollama:qwen4' },
        effective: {
          architecture: { mode: 'solo' },
          routing: { allowAgentPickEngine: false, lockedTarget: 'ollama:qwen4' },
        },
      });
      expect(created.json.settings.updatedAt).toBeTypeOf('number');

      const globalArch = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/architecture');
      expect(globalArch.json.architecture.mode).toBe('demiurge');
      expect(globalArch.json.sessionId).toBeUndefined();
      const scopedArch = await hubFetch(
        runtime.port,
        runtime.token,
        'GET',
        '/_hub/architecture?session_id=http-s1',
      );
      expect(scopedArch.json).toMatchObject({
        ok: true,
        sessionId: 'http-s1',
        architecture: { mode: 'solo' },
      });

      const scopedRead = await hubFetch(
        runtime.port,
        runtime.token,
        'GET',
        '/_hub/session-settings?session_id=http-s1',
      );
      expect(scopedRead.json).toMatchObject({
        ok: true,
        sessionId: 'http-s1',
        inherited: false,
        effective: {
          architecture: { mode: 'solo' },
          routing: { allowAgentPickEngine: false, lockedTarget: 'ollama:qwen4' },
        },
      });
      const unknownRead = await hubFetch(
        runtime.port,
        runtime.token,
        'GET',
        '/_hub/session-settings?session_id=missing-session',
      );
      expect(unknownRead.json).toMatchObject({
        ok: true,
        inherited: true,
        settings: null,
        effective: { architecture: { mode: 'demiurge' }, routing: { lockedTarget: 'auto' } },
      });

      const scopedState = await hubFetch(
        runtime.port,
        runtime.token,
        'GET',
        '/_hub/state',
        undefined,
        { 'X-AGY-Session-Id': 'http-s1' },
      );
      expect(scopedState.status).toBe(200);
      expect(scopedState.json.state.architecture.mode).toBe('solo');
      expect(scopedState.json.state.routing.lockedTarget).toBe('ollama:qwen4');
      const globalState = await hubFetch(runtime.port, runtime.token, 'GET', '/_hub/state');
      expect(globalState.json.state.architecture.mode).toBe('demiurge');
      expect(globalState.json.state.routing.lockedTarget).toBe('auto');

      const routed = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/routing', {
        sessionId: 'http-s1',
        lockedTarget: null,
      });
      expect(routed.status).toBe(200);
      expect(routed.json).toMatchObject({
        ok: true,
        sessionId: 'http-s1',
        routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
      });
      expect(routed.json.state.routing.lockedTarget).toBe('auto');
      expect(runtime.store.getState().routing.lockedTarget).toBe('auto');

      const archRoute = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/architecture', {
        sessionId: 'http-s1',
        mode: 'custom',
        customRule: { allowSubagents: false, blindMainAgent: true },
      });
      expect(archRoute.status).toBe(200);
      expect(archRoute.json).toMatchObject({
        ok: true,
        sessionId: 'http-s1',
        architecture: { mode: 'custom', customRule: { allowSubagents: false, blindMainAgent: true } },
      });
      expect(runtime.store.getState().architecture?.mode).toBe('demiurge');

      // Solo session guard triggers before candidate routing on offload/delegate.
      await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/session-settings', {
        sessionId: 'http-solo',
        architecture: { mode: 'solo' },
      });
      const soloOffload = await hubFetch(
        runtime.port,
        runtime.token,
        'POST',
        '/_hub/offload',
        { prompt: 'hello' },
        { 'X-AGY-Session-Id': 'http-solo' },
      );
      expect(soloOffload.status).toBe(409);
      expect(soloOffload.json.error).toBe('SOLO_MODE_ACTIVE');
      const invalidSessionPost = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/offload', {
        sessionId: '__proto__',
        prompt: 'hello',
      });
      expect(invalidSessionPost.status).toBe(400);
      expect(invalidSessionPost.json.error).toBe('invalid_session_id');
      const invalidQuery = await hubFetch(
        runtime.port,
        runtime.token,
        'GET',
        '/_hub/architecture?session_id=bad%00id',
      );
      expect(invalidQuery.status).toBe(400);
      expect(invalidQuery.json.error).toBe('invalid_session_id');

      const invalidRouting = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/session-settings', {
        sessionId: 'http-bad',
        routing: { lockedTarget: 'no-such-provider:model' },
      });
      expect(invalidRouting.status).toBe(400);

      const cleared = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/session-settings', {
        sessionId: 'http-s1',
        clear: true,
      });
      expect(cleared.status).toBe(200);
      expect(cleared.json).toMatchObject({ ok: true, sessionId: 'http-s1', cleared: true, settings: null });
      const fallbackAfterClear = await hubFetch(
        runtime.port,
        runtime.token,
        'GET',
        '/_hub/architecture?session_id=http-s1',
      );
      expect(fallbackAfterClear.json.architecture.mode).toBe('demiurge');
    } finally {
      await runtime.stop();
    }
  });
});
