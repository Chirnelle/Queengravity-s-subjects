import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { getProviderLoginUrl } from '../hub/iconResolver';

const customIpcSource = fs.readFileSync(path.resolve('src', 'customIpc.ts'), 'utf8');
const customIpcCompiled = ts.transpileModule(customIpcSource, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    esModuleInterop: true,
  },
}).outputText;

function loadCustomIpc(hub: any) {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const openExternal = vi.fn(async (_url: string) => undefined);
  const logSpy = vi.fn();
  const fakeConsole = { log: logSpy, info: logSpy, warn: logSpy, error: logSpy, debug: logSpy };
  const deps: Record<string, unknown> = {
    electron: {
      app: { getPath: () => os.tmpdir(), getFileIcon: undefined },
      ipcMain: {
        handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
          handlers.set(channel, handler),
        on: () => undefined,
      },
      shell: { openExternal },
    },
    path,
    'node:path': path,
    'node:child_process': { spawn: vi.fn() },
    './cryptoStore': { encryptString: (v: string) => v, decryptString: (v: string) => v },
    './modelManagement': {
      createModelManager: () => ({ store: { list: () => [] }, get: () => [] }),
    },
    './modelActions': { createModelActions: () => ({}) },
    './hub/iconResolver': {
      createIconResolver: () => ({ resolve: async () => null, clearCache: () => undefined }),
      getProviderLoginUrl,
    },
    './hub/drivers/cliSubagent': {
      launchWorkbuddySilentLogin: vi.fn(),
      resolveCliBinary: vi.fn(() => ({ available: false })),
      resolveCodebuddyBinary: vi.fn(() => ({ available: false })),
    },
    './hub/workbuddyProfiles': {
      isWorkbuddyAuthLoggedIn: vi.fn(() => false),
      reconcileWorkbuddyAuthForProfile: vi.fn(),
    },
    './hub/providers/types': { parseProviderId: () => ({}) },
    './hub/drivers/qoderTraeCli': {
      buildQoderTraeCliProbeEnv: vi.fn(() => ({})),
      launchQoderTraeOneClickAuth: vi.fn(),
      probeQoderTraeCliModels: vi.fn(),
      qoderTraeFamilyOf: vi.fn(() => undefined),
      resolveQoderTraeCliBinary: vi.fn(() => ({ available: false })),
    },
    './hub/providerDelete': { deleteProviderForHub: vi.fn() },
    './hub/providerDiscovery': { discoverProviderModelsForHub: vi.fn() },
    './hub/providerPricing': {
      autoRefreshProviderPricingForHub: vi.fn(),
      refreshProviderPricingForHub: vi.fn(),
    },
    './hub/providerGroups': {
      ProviderGroupManager: class {
        constructor() {}
      },
      probeAdHocGroup: vi.fn(),
    },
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
  runInNewContext(customIpcCompiled, {
    module: moduleObj,
    exports: moduleObj.exports,
    require: (id: string) => {
      if (!Object.prototype.hasOwnProperty.call(deps, id)) {
        throw new Error(`Unexpected dependency: ${id}`);
      }
      return deps[id];
    },
    process,
    console: fakeConsole,
    URL,
  });
  moduleObj.exports.registerCustomModelHandlers(() => hub);
  const invoke = async (channel: string, ...args: unknown[]) => {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`No handler for ${channel}`);
    return handler({}, ...args);
  };
  return { invoke, openExternal, logSpy };
}

const session = {
  sessionId: 'sess-1',
  providerId: 'groq_free',
  label: 'Groq Free',
  kind: 'manual_key' as const,
  phase: 'awaiting_user' as const,
  promptUser: true,
  steps: [],
  expiresAt: Date.now() + 60_000,
};

describe('REQ-052 free_auth IPC (hub:open-provider-login)', () => {
  it('starts a free_auth flow, opens the console URL, and leaks no secrets', async () => {
    const broadcastState = vi.fn();
    const start = vi.fn(async () => ({
      ok: true,
      session,
      openUrl: 'https://console.groq.com/keys',
    }));
    const { invoke, openExternal } = loadCustomIpc({
      freeProviderAuth: { start },
      broadcastState,
    });

    const result = await invoke('hub:open-provider-login', {
      providerId: 'groq_free',
      mode: 'free_auth',
      action: 'start',
    });

    expect(start).toHaveBeenCalledWith('groq_free');
    expect(openExternal).toHaveBeenCalledWith('https://console.groq.com/keys');
    expect(broadcastState).toHaveBeenCalledWith(true);
    expect(result).toMatchObject({
      ok: true,
      mode: 'free_auth',
      action: 'start',
      session,
    });
    expect(JSON.stringify(result)).not.toMatch(/sk-|secret|apiKey/i);
  });

  it('never opens a non-https start URL', async () => {
    const start = vi.fn(async () => ({
      ok: true,
      session,
      openUrl: 'http://insecure.example/login',
    }));
    const { invoke, openExternal } = loadCustomIpc({ freeProviderAuth: { start } });

    const result: any = await invoke('hub:open-provider-login', {
      providerId: 'groq_free',
      mode: 'free_auth',
      action: 'start',
    });

    expect(openExternal).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect(result.error).toBe('open_external_failed');
  });

  it('reopens the active login URL and handles a missing URL', async () => {
    const getOpenUrl = vi.fn(() => 'https://console.groq.com/keys');
    const first = loadCustomIpc({ freeProviderAuth: { getOpenUrl } });

    const reopened: any = await first.invoke('hub:open-provider-login', {
      providerId: 'groq_free',
      mode: 'free_auth',
      action: 'reopen',
      sessionId: 'sess-1',
    });
    expect(getOpenUrl).toHaveBeenCalledWith('sess-1');
    expect(first.openExternal).toHaveBeenCalledWith('https://console.groq.com/keys');
    expect(reopened).toMatchObject({ ok: true, mode: 'free_auth', action: 'reopen' });

    const getOpenUrlNull = vi.fn(() => null);
    const second = loadCustomIpc({ freeProviderAuth: { getOpenUrl: getOpenUrlNull } });
    const missing: any = await second.invoke('hub:open-provider-login', {
      providerId: 'groq_free',
      mode: 'free_auth',
      action: 'reopen',
    });
    expect(second.openExternal).not.toHaveBeenCalled();
    expect(missing).toMatchObject({ ok: false, error: 'no_login_url' });
  });

  it('submits manual credentials without echoing the apiKey, and returns sanitized verify error', async () => {
    const secret = 'sk-test-secret-123';
    const submitManual = vi.fn(async () => ({
      ok: false,
      errorCode: 'verify_failed',
      session: { ...session, phase: 'failed', errorCode: 'verify_failed' },
    }));
    const broadcastState = vi.fn();
    const { invoke, logSpy } = loadCustomIpc({
      freeProviderAuth: { submitManual },
      broadcastState,
    });

    const result: any = await invoke('hub:open-provider-login', {
      providerId: 'groq_free',
      mode: 'free_auth',
      action: 'submit',
      sessionId: 'sess-1',
      apiKey: secret,
      accountId: 'acct-1',
    });

    expect(submitManual).toHaveBeenCalledWith('sess-1', { apiKey: secret, accountId: 'acct-1' });
    expect(broadcastState).toHaveBeenCalledWith(true);
    expect(result).toMatchObject({
      ok: false,
      mode: 'free_auth',
      action: 'submit',
      error: 'verify_failed',
      session: { phase: 'failed', errorCode: 'verify_failed' },
    });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify(logSpy.mock.calls)).not.toContain(secret);
  });

  it('cancels a free_auth session and returns the session', async () => {
    const cancelled = { ...session, phase: 'cancelled', promptUser: false };
    const cancel = vi.fn(() => ({ ok: true, session: cancelled }));
    const broadcastState = vi.fn();
    const { invoke } = loadCustomIpc({ freeProviderAuth: { cancel }, broadcastState });

    const result = await invoke('hub:open-provider-login', {
      providerId: 'groq_free',
      mode: 'free_auth',
      action: 'cancel',
      sessionId: 'sess-1',
    });

    expect(cancel).toHaveBeenCalledWith('sess-1');
    expect(broadcastState).toHaveBeenCalledWith(true);
    expect(result).toMatchObject({
      ok: true,
      mode: 'free_auth',
      action: 'cancel',
      session: cancelled,
    });
  });

  it('keeps legacy string provider login behavior unchanged', async () => {
    const { invoke, openExternal } = loadCustomIpc({});

    const result = await invoke('hub:open-provider-login', 'google_gemini');

    expect(openExternal).toHaveBeenCalledWith('https://aistudio.google.com/apikey');
    expect(result).toMatchObject({ ok: true, url: 'https://aistudio.google.com/apikey' });
  });

  it('returns free_auth_unavailable when hub lacks freeProviderAuth', async () => {
    const { invoke } = loadCustomIpc({});

    const result = await invoke('hub:open-provider-login', {
      providerId: 'groq_free',
      mode: 'free_auth',
      action: 'start',
    });

    expect(result).toMatchObject({ ok: false, mode: 'free_auth', error: 'free_auth_unavailable' });
  });

  it('rejects unknown free_auth actions', async () => {
    const { invoke } = loadCustomIpc({ freeProviderAuth: {} });

    const result = await invoke('hub:open-provider-login', {
      providerId: 'groq_free',
      mode: 'free_auth',
      action: 'bogus',
    });

    expect(result).toMatchObject({
      ok: false,
      mode: 'free_auth',
      action: 'bogus',
      error: 'invalid_action',
    });
  });
});
