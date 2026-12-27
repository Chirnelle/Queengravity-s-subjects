import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { runInNewContext } from 'node:vm';
import * as ts from 'typescript';
import { HubStateStore } from '../hub/stateStore';
import { assertDispatchAllowed, ContractViolationError, validateTaskPacket } from '../hub/contractV1';
import { resolveRoutingPlan } from '../hub/routingPlan';
import { evaluateNativeSubagentPolicy } from '../hub/policyGuard';
import { LocalModelLifecycleManager } from '../hub/localModelLifecycle';
import { createHubRuntime, type HubRuntime } from '../hub/index';

const tempDirs: string[] = [];
const runtimes: HubRuntime[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-architecture-'));
  tempDirs.push(dir);
  return dir;
}

function makeStore(dataDir = makeTempDir()): HubStateStore {
  return new HubStateStore({
    dataDir,
    watch: false,
    cliReady: false,
    env: {} as NodeJS.ProcessEnv,
    loadCustomModels: () => [],
  });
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

afterEach(async () => {
  while (runtimes.length > 0) {
    const runtime = runtimes.pop()!;
    try {
      await runtime.stop();
    } catch {
      /* ignore */
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('Batch 1 — architecture & peer review state persistence', () => {
  it('initializes new stores with Auto + safe peer review defaults', () => {
    const store = makeStore();
    expect(store.getState().architecture).toEqual({ mode: 'demiurge' });
    expect(store.getState().peerReview).toEqual({
      enabled: false,
      maxRounds: 1,
      reviewerStrategy: 'different_provider',
      maxReviewCostUsd: 0.1,
      stopOnPassOrNoDiff: true,
      onExhausted: 'escalate',
    });
  });

  it('migrates legacy hub-state.json without architecture/peerReview fields (zero migration)', () => {
    const dir = makeTempDir();
    const hubDir = path.join(dir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    fs.writeFileSync(
      path.join(hubDir, 'hub-state.json'),
      JSON.stringify({
        version: 1,
        updatedAt: new Date(0).toISOString(),
        routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
        deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
        ui: { pinnedSlots: ['deepseek'] },
      }),
      'utf8',
    );
    const store = makeStore(dir);
    expect(store.getState().architecture).toEqual({ mode: 'demiurge' });
    expect(store.getState().peerReview).toMatchObject({
      enabled: false,
      maxRounds: 1,
      maxReviewCostUsd: 0.1,
      onExhausted: 'escalate',
    });
    const persisted = JSON.parse(fs.readFileSync(path.join(hubDir, 'hub-state.json'), 'utf8'));
    expect(persisted.architecture.mode).toBe('demiurge');
    expect(persisted.peerReview.maxRounds).toBe(1);
  });

  it('tolerates corrupted persisted architecture/peerReview values and clamps limits', () => {
    const dir = makeTempDir();
    const hubDir = path.join(dir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    fs.writeFileSync(
      path.join(hubDir, 'hub-state.json'),
      JSON.stringify({
        version: 1,
        updatedAt: new Date(0).toISOString(),
        architecture: {
          mode: 'solo',
          previousNonSoloMode: 'orchestrator',
          customRule: {
            version: 1,
            allowSubagents: 'yes',
            allowDagOrchestrator: false,
            blindMainAgent: true,
            maxSubagentTurns: 999,
            allowedTiers: [' tier_fast ', 'tier_fast', 4, 'tier_standard'],
            customPromptSnippet: 123,
          },
        },
        peerReview: {
          enabled: 'nope',
          maxRounds: 99,
          reviewerStrategy: 'unknown',
          maxReviewCostUsd: -5,
          stopOnPassOrNoDiff: 'x',
          onExhausted: 'bogus',
        },
      }),
      'utf8',
    );
    const store = makeStore(dir);
    const state = store.getState();
    expect(state.architecture?.mode).toBe('solo');
    expect(state.architecture?.previousNonSoloMode).toBe('orchestrator');
    expect(state.architecture?.customRule).toEqual({
      version: 1,
      allowSubagents: true,
      allowDagOrchestrator: false,
      blindMainAgent: true,
      maxSubagentTurns: 100,
      allowedTiers: ['tier_fast', 'tier_standard'],
    });
    expect(state.peerReview).toEqual({
      enabled: false,
      maxRounds: 2,
      reviewerStrategy: 'different_provider',
      maxReviewCostUsd: 0,
      stopOnPassOrNoDiff: true,
      onExhausted: 'escalate',
    });
  });

  it('Solo round-trips to the previous non-solo mode + config across reloads', () => {
    const dir = makeTempDir();
    const store = makeStore(dir);
    store.setArchitectureMode('custom', {
      customRule: {
        allowSubagents: false,
        allowDagOrchestrator: true,
        blindMainAgent: true,
        maxSubagentTurns: 12,
        allowedTiers: ['tier_fast', 'tier_standard'],
        customPromptSnippet: 'Be strict',
      },
    });
    const customRule = store.getState().architecture?.customRule;
    expect(customRule).toEqual({
      version: 1,
      allowSubagents: false,
      allowDagOrchestrator: true,
      blindMainAgent: true,
      maxSubagentTurns: 12,
      allowedTiers: ['tier_fast', 'tier_standard'],
      customPromptSnippet: 'Be strict',
    });

    store.setArchitectureMode('solo');
    expect(store.getState().architecture).toEqual({
      mode: 'solo',
      previousNonSoloMode: 'custom',
      customRule,
    });

    const reloaded = makeStore(dir);
    expect(reloaded.getState().architecture?.mode).toBe('solo');
    expect(reloaded.getState().architecture?.previousNonSoloMode).toBe('custom');

    reloaded.setArchitectureMode(undefined, { restorePrevious: true });
    expect(reloaded.getState().architecture).toEqual({
      mode: 'custom',
      customRule,
    });
  });

  it('switching explicitly from Solo clears previousNonSoloMode; invalid modes throw coded errors', () => {
    const store = makeStore();
    store.setArchitectureMode('boss');
    store.setArchitectureMode('solo');
    expect(store.getState().architecture?.previousNonSoloMode).toBe('boss');
    store.setArchitectureMode('orchestrator');
    expect(store.getState().architecture).toEqual({ mode: 'orchestrator' });

    expect(() => store.setArchitectureMode('automatic')).toThrowError(/Unknown architecture mode/);
    try {
      store.setArchitectureMode('automatic');
    } catch (error) {
      expect((error as { code?: string }).code).toBe('invalid_architecture_mode');
    }
    expect(() => store.setArchitectureMode(undefined)).toThrowError(/required/);
  });

  it('validates and updates Custom rules; null clears optional fields', () => {
    const store = makeStore();
    const state = store.setArchitectureMode('custom', {
      customRule: {
        allowSubagents: true,
        allowDagOrchestrator: false,
        blindMainAgent: false,
        maxSubagentTurns: 0,
        allowedTiers: [' a ', 'a', 'b'],
        customPromptSnippet: '  hello  ',
      },
    });
    expect(state.architecture?.customRule).toEqual({
      version: 1,
      allowSubagents: true,
      allowDagOrchestrator: false,
      blindMainAgent: false,
      maxSubagentTurns: 1,
      allowedTiers: ['a', 'b'],
      customPromptSnippet: 'hello',
    });

    const cleared = store.setCustomArchitectureRule({
      maxSubagentTurns: null,
      allowedTiers: null,
      customPromptSnippet: null,
    });
    expect(cleared.architecture?.customRule).toEqual({
      version: 1,
      allowSubagents: true,
      allowDagOrchestrator: false,
      blindMainAgent: false,
    });

    expect(() => store.setCustomArchitectureRule({ allowSubagents: 'yes' as never })).toThrowError(/boolean/);
    expect(() => store.setCustomArchitectureRule({ allowedTiers: [1] as never })).toThrowError(/array of strings/);
  });

  it('validates and clamps peer review policy updates', () => {
    const store = makeStore();
    expect(store.setPeerReviewPolicy({ enabled: true }).peerReview?.enabled).toBe(true);
    const clamped = store.setPeerReviewPolicy({ maxRounds: 9, maxReviewCostUsd: -2 });
    expect(clamped.peerReview?.maxRounds).toBe(2);
    expect(clamped.peerReview?.maxReviewCostUsd).toBe(0);
    const lowered = store.setPeerReviewPolicy({ maxRounds: 0, maxReviewCostUsd: 5000 });
    expect(lowered.peerReview?.maxRounds).toBe(1);
    expect(lowered.peerReview?.maxReviewCostUsd).toBe(1000);

    expect(() => store.setPeerReviewPolicy({ enabled: 'yes' as never })).toThrowError(/boolean/);
    expect(() => store.setPeerReviewPolicy({ maxRounds: 'x' as never })).toThrowError(/maxRounds/);
    expect(() => store.setPeerReviewPolicy({ reviewerStrategy: 'same' as never })).toThrowError(/reviewerStrategy/);
    expect(() => store.setPeerReviewPolicy({ onExhausted: 'ignore' as never })).toThrowError(/onExhausted/);
    expect(() => store.setPeerReviewPolicy({})).toThrowError(/at least one/);
  });
});

describe('Batch 1 — Solo architecture dispatch guards', () => {
  it('assertDispatchAllowed rejects Solo with 409 SOLO_MODE_ACTIVE and allows Demiurge', () => {
    const packet = validateTaskPacket({
      packetId: 'pkt-solo-1',
      title: 'Solo guard',
      objective: 'Do not dispatch in solo',
      writeDomain: 'src',
      tool: 'offload_fast_task',
    });
    let caught: unknown;
    try {
      assertDispatchAllowed(packet, {
        env: {} as NodeJS.ProcessEnv,
        dirs: [],
        architectureMode: 'solo',
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ContractViolationError);
    expect((caught as { code?: string }).code).toBe('SOLO_MODE_ACTIVE');
    expect((caught as { status?: number }).status).toBe(409);

    expect(() =>
      assertDispatchAllowed(packet, {
        env: {} as NodeJS.ProcessEnv,
        dirs: [],
        architectureMode: 'demiurge',
      }),
    ).not.toThrow();
  });

  it('routingPlan and native subagent guard reject Solo state', () => {
    const store = makeStore();
    store.setArchitectureMode('solo');
    const plan = resolveRoutingPlan(
      { channel: 'hub_mcp', tool: 'offload_fast_task', estimatedTokens: 10 },
      store.getState(),
      store.getConfigs(),
    );
    expect(plan.allowed).toBe(false);
    expect(plan.decisionMeta.rejectedCode).toBe('SOLO_MODE_ACTIVE');
    expect(plan.decisionMeta.reason).toMatch(/Solo mode/i);
    expect(plan.decisionMeta.hint).toBeTruthy();

    const native = evaluateNativeSubagentPolicy(store.getState(), 'auto', store.getConfigs());
    expect(native.allowed).toBe(false);
    expect(native.reason).toMatch(/Solo mode/i);
  });

  it('POST /_hub/architecture and /_hub/peer-review persist, broadcast and block dispatch in Solo', async () => {
    const runtime = await createHubRuntime({
      dataDir: makeTempDir(),
      port: 0,
      watch: false,
      cliReady: false,
      env: {} as NodeJS.ProcessEnv,
      loadCustomModels: () => [],
    });
    runtimes.push(runtime);

    const unauth = await hubFetch(runtime.port, '', 'POST', '/_hub/architecture', { mode: 'solo' });
    expect(unauth.status).toBe(401);

    const invalid = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/architecture', { mode: 'nope' });
    expect(invalid.status).toBe(400);
    expect(invalid.json.ok).toBe(false);
    expect(invalid.json.error).toBe('invalid_architecture_mode');

    const solo = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/architecture', { mode: 'solo' });
    expect(solo.status).toBe(200);
    expect(solo.json.ok).toBe(true);
    expect(solo.json.architecture).toMatchObject({ mode: 'solo', previousNonSoloMode: 'demiurge' });
    expect(solo.json.peerReview).toMatchObject({ enabled: false, maxRounds: 1 });

    const blocked = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/offload', { prompt: 'hello' });
    expect(blocked.status).toBe(409);
    expect(blocked.json.code).toBe('SOLO_MODE_ACTIVE');

    const restored = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/architecture', {
      restorePrevious: true,
    });
    expect(restored.status).toBe(200);
    expect(restored.json.architecture).toEqual({ mode: 'demiurge' });

    const custom = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/architecture', {
      mode: 'custom',
      customRule: {
        allowSubagents: true,
        allowDagOrchestrator: false,
        blindMainAgent: true,
        maxSubagentTurns: 12,
        allowedTiers: ['tier_fast'],
        customPromptSnippet: 'Check twice',
      },
    });
    expect(custom.status).toBe(200);
    expect(custom.json.architecture).toMatchObject({
      mode: 'custom',
      customRule: {
        version: 1,
        allowSubagents: true,
        allowDagOrchestrator: false,
        blindMainAgent: true,
        maxSubagentTurns: 12,
        allowedTiers: ['tier_fast'],
        customPromptSnippet: 'Check twice',
      },
    });

    const badRule = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/architecture', {
      mode: 'custom',
      customRule: { allowSubagents: 'nope' },
    });
    expect(badRule.status).toBe(400);
    expect(badRule.json.error).toBe('invalid_custom_rule');

    const peerOn = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/peer-review', { enabled: true });
    expect(peerOn.status).toBe(200);
    expect(peerOn.json.peerReview.enabled).toBe(true);

    const peerClamped = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/peer-review', {
      maxRounds: 8,
      maxReviewCostUsd: -3,
    });
    expect(peerClamped.status).toBe(200);
    expect(peerClamped.json.peerReview).toMatchObject({ maxRounds: 2, maxReviewCostUsd: 0 });

    const peerInvalid = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/peer-review', {
      enabled: 'yes',
    });
    expect(peerInvalid.status).toBe(400);
    expect(peerInvalid.json.ok).toBe(false);
  });

  it('wires hub:set-architecture and hub:set-peer-review over IPC with validation, persistence and broadcast', async () => {
    const source = fs.readFileSync(path.resolve('src', 'customIpc.ts'), 'utf8');
    const compiled = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        esModuleInterop: true,
      },
    }).outputText;
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const deps: Record<string, unknown> = {
      electron: {
        app: { getPath: () => os.tmpdir(), getFileIcon: undefined },
        ipcMain: {
          handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
            handlers.set(channel, handler),
          on: () => undefined,
        },
        shell: { openExternal: () => undefined },
      },
      path,
      'node:path': path,
      'node:child_process': {
        spawn: () => {
          throw new Error('unexpected spawn');
        },
      },
      './cryptoStore': { encryptString: (v: string) => v, decryptString: (v: string) => v },
      './modelManagement': {
        createModelManager: () => ({ store: { list: () => [] }, get: () => [] }),
      },
      './modelActions': { createModelActions: () => ({}) },
      './hub/iconResolver': {
        createIconResolver: () => ({ resolve: async () => null, clearCache: () => undefined }),
        getProviderLoginUrl: () => undefined,
      },
      './hub/drivers/cliSubagent': {
        launchWorkbuddySilentLogin: async () => ({}),
        resolveCliBinary: () => ({ available: false }),
        resolveCodebuddyBinary: () => ({ available: false }),
      },
      './hub/workbuddyProfiles': {
        isWorkbuddyAuthLoggedIn: () => false,
        reconcileWorkbuddyAuthForProfile: () => ({}),
      },
      './hub/drivers/qoderTraeCli': {
        probeQoderTraeCliModels: () => ({ models: [] }),
        qoderTraeFamilyOf: () => null,
      },
      './hub/providers/types': { parseProviderId: () => ({ providerId: 'deepseek' }) },
      './hub/providerGroups': {
        ProviderGroupManager: class {
          listGroups() {
            return [];
          }
          toRecord() {
            return {};
          }
        },
      },
      './hub/providerDelete': { deleteProviderForHub: () => ({}) },
      './hub/providerDiscovery': { discoverProviderModelsForHub: () => ({}) },
      './hub/providerPricing': { refreshProviderPricingForHub: () => ({}) },
      './proxy/deepseekMonitor': {
        getDeepseekStats: () => ({ balance: null }),
        getReasoningEffort: () => ({}),
        getSubagentModel: () => null,
        isDeepseekModel: () => false,
        refreshDeepseekBalance: async () => ({ isAvailable: true, balances: [], fetchedAt: 1 }),
        resetDeepseekSession: () => undefined,
        setReasoningEffort: () => undefined,
        setSessionReasoningEffort: () => undefined,
        setSubagentModel: () => undefined,
        consumeOverlayDumpRequest: () => false,
        recordOverlayDump: () => undefined,
      },
    };
    const moduleObj = { exports: {} as Record<string, any> };
    runInNewContext(compiled, {
      module: moduleObj,
      exports: moduleObj.exports,
      require: (id: string) => {
        if (!Object.prototype.hasOwnProperty.call(deps, id)) {
          throw new Error(`Unexpected dependency: ${id}`);
        }
        return deps[id];
      },
      process,
      console,
      URL,
      setTimeout,
      clearTimeout,
    });
    const dataDir = makeTempDir();
    const store = makeStore(dataDir);
    let broadcasts = 0;
    const localFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ status: 'ok' }),
    }));
    const localModelLifecycle = new LocalModelLifecycleManager({
      fetch: localFetch as unknown as typeof fetch,
      now: () => 1_000_000,
    });
    const hub = {
      store,
      localModelLifecycle,
      broadcastState: () => {
        broadcasts += 1;
      },
    };
    moduleObj.exports.registerCustomModelHandlers(() => hub);
    const invoke = (channel: string, ...args: unknown[]) => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`No handler for ${channel}`);
      return handler({}, ...args);
    };
    expect(handlers.has('hub:set-architecture')).toBe(true);
    expect(handlers.has('hub:set-peer-review')).toBe(true);
    expect(handlers.has('hub:set-local-model-idle')).toBe(true);
    expect(handlers.has('hub:unload-local-model')).toBe(true);

    const solo = (await invoke('hub:set-architecture', { mode: 'solo' })) as any;
    expect(solo.success).toBe(true);
    expect(solo.architecture).toMatchObject({ mode: 'solo', previousNonSoloMode: 'demiurge' });
    expect(solo.peerReview.enabled).toBe(false);
    expect(broadcasts).toBe(1);

    const restored = (await invoke('hub:set-architecture', { restorePrevious: true })) as any;
    expect(restored.success).toBe(true);
    expect(restored.architecture.mode).toBe('demiurge');

    const custom = (await invoke('hub:set-architecture', {
      mode: 'custom',
      customRule: { allowSubagents: false, maxSubagentTurns: 4, customPromptSnippet: 'Rule!' },
    })) as any;
    expect(custom.success).toBe(true);
    expect(custom.architecture.customRule).toMatchObject({
      allowSubagents: false,
      maxSubagentTurns: 4,
      customPromptSnippet: 'Rule!',
    });

    const badMode = (await invoke('hub:set-architecture', { mode: 'nope' })) as any;
    expect(badMode.success).toBe(false);
    expect(badMode.error).toBe('invalid_architecture_mode');

    const sessArch = (await invoke('hub:set-architecture', { mode: 'solo', sessionId: 'ipc-s1' })) as any;
    expect(sessArch.success).toBe(true);
    expect(sessArch.sessionId).toBe('ipc-s1');
    expect(sessArch.architecture).toMatchObject({ mode: 'solo', previousNonSoloMode: 'custom' });
    expect(store.getState().architecture?.mode).toBe('custom');

    const sessRouting = (await invoke('hub:set-routing', {
      sessionId: 'ipc-s1',
      allowAgentPickEngine: false,
      lockedTarget: 'workbuddy-cn',
    })) as any;
    expect(sessRouting.success).toBe(true);
    expect(sessRouting.routing).toMatchObject({ allowAgentPickEngine: false, lockedTarget: 'workbuddy-cn' });
    expect(store.getState().routing.lockedTarget).toBe('auto');

    const scopedState = (await invoke('hub:get-state', { sessionId: 'ipc-s1' })) as any;
    expect(scopedState.state.architecture.mode).toBe('solo');
    expect(scopedState.state.routing.lockedTarget).toBe('workbuddy-cn');
    const invalidSession = (await invoke('hub:set-architecture', {
      sessionId: '__proto__',
      mode: 'solo',
    })) as any;
    expect(invalidSession.success).toBe(false);
    expect(invalidSession.error).toBe('invalid_session_id');

    const pr = (await invoke('hub:set-peer-review', {
      enabled: true,
      maxRounds: 9,
      maxReviewCostUsd: 0.25,
    })) as any;
    expect(pr.success).toBe(true);
    expect(pr.peerReview).toMatchObject({ enabled: true, maxRounds: 2, maxReviewCostUsd: 0.25 });
    expect(store.getState().peerReview?.enabled).toBe(true);

    const badPr = (await invoke('hub:set-peer-review', { enabled: 'yes' })) as any;
    expect(badPr.success).toBe(false);
    expect(badPr.error).toBe('invalid_peer_review_policy');

    const idleCfg = (await invoke('hub:set-local-model-idle', {
      enabled: true,
      idleTimeoutMinutes: 30,
    })) as any;
    expect(idleCfg.success).toBe(true);
    expect(idleCfg.config).toEqual({
      enabled: true,
      idleTimeoutMs: 1_800_000,
      cliEnabled: true,
      cliIdleTimeoutMs: 1_800_000,
      ideEnabled: true,
      ideIdleTimeoutMs: 600_000,
    });
    expect(localModelLifecycle.getConfig()).toEqual({
      enabled: true,
      idleTimeoutMs: 1_800_000,
      cliEnabled: true,
      cliIdleTimeoutMs: 1_800_000,
      ideEnabled: true,
      ideIdleTimeoutMs: 600_000,
    });
    expect(idleCfg.localModelsStatus?.config).toEqual({
      enabled: true,
      idleTimeoutMs: 1_800_000,
      cliEnabled: true,
      cliIdleTimeoutMs: 1_800_000,
      ideEnabled: true,
      ideIdleTimeoutMs: 600_000,
    });

    const idleOff = (await invoke('hub:set-local-model-idle', false)) as any;
    expect(idleOff.success).toBe(true);
    expect(idleOff.config).toEqual({
      enabled: false,
      idleTimeoutMs: 1_800_000,
      cliEnabled: true,
      cliIdleTimeoutMs: 1_800_000,
      ideEnabled: true,
      ideIdleTimeoutMs: 600_000,
    });
    expect(idleOff.localModelsStatus?.config).toEqual({
      enabled: false,
      idleTimeoutMs: 1_800_000,
      cliEnabled: true,
      cliIdleTimeoutMs: 1_800_000,
      ideEnabled: true,
      ideIdleTimeoutMs: 600_000,
    });

    const badIdle = (await invoke('hub:set-local-model-idle', { enabled: 'yes' })) as any;
    expect(badIdle.success).toBe(false);
    expect(badIdle.error).toBe('invalid_enabled');

    localModelLifecycle.markStart('ipc-1', 'ollama', 'qwen4', 'http://127.0.0.1:11434/v1/chat/completions');
    localModelLifecycle.markEnd('ipc-1');
    const unloaded = (await invoke('hub:unload-local-model', { providerId: 'ollama' })) as any;
    expect(unloaded.success).toBe(true);
    expect(unloaded.results).toEqual([
      {
        providerId: 'ollama',
        modelId: 'qwen4',
        unloaded: true,
        status: 'unloaded',
        reason: 'ollama_keep_alive_0',
      },
    ]);
    expect(localFetch).toHaveBeenCalledTimes(1);

    // State survives a fresh store over the same data directory.
    const reloaded = makeStore(dataDir);
    expect(reloaded.getState().architecture?.mode).toBe('custom');
    expect(reloaded.getState().peerReview?.maxReviewCostUsd).toBe(0.25);
    expect(reloaded.getEffectiveState('ipc-s1').architecture?.mode).toBe('solo');
    expect(reloaded.getEffectiveState('ipc-s1').routing.lockedTarget).toBe('workbuddy-cn');
    expect(reloaded.getLocalModelLifecycleConfig()).toEqual({
      enabled: false,
      idleTimeoutMs: 1_800_000,
      cliEnabled: true,
      cliIdleTimeoutMs: 1_800_000,
      ideEnabled: true,
      ideIdleTimeoutMs: 600_000,
    });
  });
});
