/**
 * Contract v1 A3 — CLI model probing (account-profile env, no fake fallback
 * models, surfaced failures) and refresh-quota CLI provider coverage.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

import {
  buildQoderTraeCliProbeEnv,
  probeQoderTraeCliModels,
  qoderTraeFamilyOf,
} from '../hub/drivers/qoderTraeCli';
import { discoverProviderModelsForHub } from '../hub/providerDiscovery';
import { handleHubRequest } from '../hub/httpRoutes';
import { HubStateStore } from '../hub/stateStore';
import { parseProviderId } from '../hub/providers/types';

const roots: string[] = [];
afterEach(() => {
  while (roots.length) {
    fs.rmSync(roots.pop()!, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

function tempDir(prefix = 'agy-a3-cli-probe-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function missingCliEnv(root: string): NodeJS.ProcessEnv {
  const emptyHome = path.join(root, 'empty-home');
  const emptyLocal = path.join(root, 'empty-local');
  fs.mkdirSync(emptyHome, { recursive: true });
  fs.mkdirSync(emptyLocal, { recursive: true });
  return {
    ...process.env,
    USERPROFILE: emptyHome,
    HOME: emptyHome,
    LOCALAPPDATA: emptyLocal,
    PATH: '',
  };
}

function writeFakeCli(
  root: string,
  family: 'qoder' | 'trae',
  mode: 'ok' | 'unparseable' | 'fail' = 'ok',
): NodeJS.ProcessEnv {
  const home = path.join(root, 'home');
  const localAppData = path.join(root, 'localappdata');
  const jsDir = path.join(root, `fake-${family}-${mode}`);
  const binDir = path.join(root, `bin-${family}-${mode}`);
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(localAppData, { recursive: true });
  fs.mkdirSync(jsDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const jsPath = path.join(jsDir, 'cli.js');
  const js = [
    "const path = require('path');",
    `const mode = ${JSON.stringify(mode)};`,
    "if (mode === 'fail') { process.stderr.write('boom'); process.exit(1); }",
    "if (mode === 'unparseable') { process.stdout.write('[not-json'); process.exit(0); }",
    'const env = process.env;',
    "const tr = env.TRAE_HOME ? path.basename(env.TRAE_HOME) : '';",
    "const tc = env.TRAECLI_HOME ? path.basename(env.TRAECLI_HOME) : '';",
    "const qc = env.QODER_CONFIG_DIR ? path.basename(env.QODER_CONFIG_DIR) : '';",
    "const id = tr || tc || qc ? 'env-' + [tr, tc, qc].join('-') : 'env-none';",
    "process.stdout.write(JSON.stringify({ models: [{ id, available: true }] }));",
  ].join('\n');
  fs.writeFileSync(jsPath, js, 'utf8');

  if (process.platform === 'win32') {
    const cmdName = family === 'qoder' ? 'qodercli.cmd' : 'trae-cli.cmd';
    fs.writeFileSync(
      path.join(binDir, cmdName),
      `@echo off\r\n"${process.execPath}" "${jsPath}"\r\n`,
      'utf8',
    );
  } else {
    const binName = family === 'qoder' ? 'qodercli' : 'trae-cli';
    const binPath = path.join(binDir, binName);
    fs.writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}"\n`, 'utf8');
    fs.chmodSync(binPath, 0o755);
  }

  return {
    ...process.env,
    USERPROFILE: home,
    HOME: home,
    LOCALAPPDATA: localAppData,
    PATH: binDir,
    PATHEXT: '.CMD;.BAT;.EXE;.COM',
  };
}

function makeStore(root: string): HubStateStore {
  return new HubStateStore({ dataDir: root, watch: false } as any);
}

/* ------------------------------------------------------------------ */
/* Probe fallback removal                                              */
/* ------------------------------------------------------------------ */

describe('A3 — probeQoderTraeCliModels never returns placeholder models', () => {
  it('returns available:false with empty models when the CLI binary is missing', () => {
    const root = tempDir();
    const probe = probeQoderTraeCliModels('trae', missingCliEnv(root));
    expect(probe.available).toBe(false);
    expect(probe.models).toEqual([]);
    expect(probe.modelDetails).toEqual([]);
    expect(probe.errorCode).toBe('cli_not_found');
    expect(probe.error).toMatch(/trae CLI binary not found/i);
    expect(probe.models).not.toContain('trae-default');
    expect(probe.models).not.toContain('auto');
  });

  it('returns available:false with explicit error when CLI output is unparseable or fails', () => {
    const unparseableRoot = tempDir();
    const unparseable = probeQoderTraeCliModels(
      'trae',
      writeFakeCli(unparseableRoot, 'trae', 'unparseable'),
    );
    expect(unparseable.available).toBe(false);
    expect(unparseable.models).toEqual([]);
    expect(unparseable.errorCode).toBe('empty_model_list');
    expect(unparseable.error).toMatch(/no parseable models/i);

    const failRoot = tempDir();
    const failed = probeQoderTraeCliModels('qoder', writeFakeCli(failRoot, 'qoder', 'fail'));
    expect(failed.available).toBe(false);
    expect(failed.models).toEqual([]);
    expect(failed.errorCode).toBe('probe_failed');
    expect(failed.error).toMatch(/model probe failed/i);
  });

  it('returns real parsed models when the fake CLI emits a model list', () => {
    const root = tempDir();
    const probe = probeQoderTraeCliModels('trae', writeFakeCli(root, 'trae', 'ok'));
    expect(probe.available).toBe(true);
    expect(probe.error).toBeUndefined();
    expect(probe.errorCode).toBeUndefined();
    expect(probe.models).toEqual(['env-none']);
    expect(probe.modelDetails).toEqual([{ id: 'env-none', available: true }]);
  });
});

/* ------------------------------------------------------------------ */
/* Account-profile env propagation                                     */
/* ------------------------------------------------------------------ */

describe('A3 — account profile env propagation', () => {
  it('builds TRAE_HOME/TRAECLI_HOME for trae and QODER_CONFIG_DIR for qoder from resolveAccountCliEnv', () => {
    const resolveAccountCliEnv = vi.fn((providerId: string) =>
      providerId.startsWith('trae')
        ? { traeHome: ' /profiles/trae-acct ', hasProfileAuth: true }
        : { configDir: ' /profiles/qoder-acct ', hasProfileAuth: true },
    );
    const base = { FOO: 'keep' };
    const traeEnv = buildQoderTraeCliProbeEnv('trae', 'trae-global', { resolveAccountCliEnv }, base);
    expect(resolveAccountCliEnv).toHaveBeenCalledWith('trae-global');
    expect(traeEnv).toMatchObject({
      FOO: 'keep',
      TRAE_HOME: '/profiles/trae-acct',
      TRAECLI_HOME: '/profiles/trae-acct',
    });
    expect(traeEnv.QODER_CONFIG_DIR).toBeUndefined();

    const qoderEnv = buildQoderTraeCliProbeEnv('qoder', 'qoder-global', { resolveAccountCliEnv }, base);
    expect(resolveAccountCliEnv).toHaveBeenCalledWith('qoder-global');
    expect(qoderEnv).toMatchObject({ FOO: 'keep', QODER_CONFIG_DIR: '/profiles/qoder-acct' });
    expect(qoderEnv.TRAE_HOME).toBeUndefined();
  });

  it('providerDiscovery passes resolved account env into probe and reports failures without placeholders', async () => {
    const root = tempDir();
    const store = makeStore(root);
    try {
      const resolveAccountCliEnv = vi.fn(() => ({ traeHome: path.join(root, 'acct-trae-global'), hasProfileAuth: true }));
      const okRes = await discoverProviderModelsForHub(
        { store, providerId: 'trae-global' },
        { env: writeFakeCli(root, 'trae', 'ok'), providerAccounts: { resolveAccountCliEnv } as any },
      );
      expect(resolveAccountCliEnv).toHaveBeenCalledWith('trae-global');
      expect(okRes.ok).toBe(true);
      expect(okRes.resolvedFormat).toBe('cli');
      expect(okRes.models.map((m) => m.id)).toEqual(['env-acct-trae-global-acct-trae-global-']);
      expect(okRes.models.map((m) => m.id)).not.toContain('trae-default');

      const failRes = await discoverProviderModelsForHub(
        { store, providerId: 'trae-global' },
        { env: missingCliEnv(root), providerAccounts: { resolveAccountCliEnv } as any },
      );
      expect(failRes.ok).toBe(false);
      expect(failRes.models).toEqual([]);
      expect(failRes.error?.code).toBe('cli_not_found');
      expect(failRes.error?.message).toMatch(/trae CLI binary not found/i);
    } finally {
      store.dispose();
    }
  });
});

/* ------------------------------------------------------------------ */
/* HTTP /_hub/providers/cli/probe                                     */
/* ------------------------------------------------------------------ */

async function callHubProbe(
  store: HubStateStore,
  hubDir: string,
  body: unknown,
  extra: Record<string, unknown> = {},
) {
  const payload = JSON.stringify(body);
  const req: any = Readable.from([Buffer.from(payload)]);
  req.method = 'POST';
  req.url = '/_hub/providers/cli/probe';
  req.headers = { authorization: 'Bearer test-token', 'content-type': 'application/json' };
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
    store,
    tasks: { abortTask: vi.fn() } as any,
    quota: {} as any,
    token: 'test-token',
    instance: 'test',
    hubDir,
    ...extra,
  });
  const started = Date.now();
  while (!res.writableEnded && Date.now() - started < 5000) {
    await new Promise((r) => setTimeout(r, 2));
  }
  return { status, json: text ? (JSON.parse(text) as any) : undefined };
}

describe('A3 — HTTP cli/probe route', () => {
  it('passes resolved account env to the CLI probe and returns parsed models', async () => {
    const root = tempDir();
    const hubDir = path.join(root, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    const store = makeStore(root);
    try {
      const resolveAccountCliEnv = vi.fn(() => ({ traeHome: path.join(root, 'acct-http-trae'), hasProfileAuth: true }));
      const res = await callHubProbe(
        store,
        hubDir,
        { providerId: 'trae-global' },
        { env: writeFakeCli(root, 'trae', 'ok'), providerAccounts: { resolveAccountCliEnv } },
      );
      expect(res.status).toBe(200);
      expect(resolveAccountCliEnv).toHaveBeenCalledWith('trae-global');
      expect(res.json.ok).toBe(true);
      expect(res.json.available).toBe(true);
      expect(res.json.family).toBe('trae');
      expect(res.json.models).toEqual(['env-acct-http-trae-acct-http-trae-']);
      expect(res.json.models).not.toContain('trae-default');
    } finally {
      store.dispose();
    }
  });

  it('surfaces probe failure with ok:false and empty models (no placeholders)', async () => {
    const root = tempDir();
    const hubDir = path.join(root, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    const store = makeStore(root);
    try {
      const res = await callHubProbe(
        store,
        hubDir,
        { providerId: 'qoder-global' },
        { env: missingCliEnv(root) },
      );
      expect(res.status).toBe(200);
      expect(res.json.ok).toBe(false);
      expect(res.json.available).toBe(false);
      expect(res.json.models).toEqual([]);
      expect(res.json.errorCode).toBe('cli_not_found');
      expect(res.json.error).toMatch(/qoder CLI binary not found/i);
    } finally {
      store.dispose();
    }
  });

  it('rejects unknown families with 400', async () => {
    const root = tempDir();
    const hubDir = path.join(root, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    const store = makeStore(root);
    try {
      const res = await callHubProbe(store, hubDir, { providerId: 'deepseek' });
      expect(res.status).toBe(400);
      expect(res.json).toMatchObject({ ok: false, error: 'invalid_provider' });
    } finally {
      store.dispose();
    }
  });
});

/* ------------------------------------------------------------------ */
/* customIpc cli-probe & refresh-quota                                 */
/* ------------------------------------------------------------------ */

const customIpcSource = fs.readFileSync(path.resolve('src', 'customIpc.ts'), 'utf8');
const customIpcCompiled = ts.transpileModule(customIpcSource, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    esModuleInterop: true,
  },
}).outputText;

function loadCustomIpc(opts: {
  hub: any;
  probeQoderTraeCliModels?: (...args: unknown[]) => unknown;
  resolveQoderTraeCliBinary?: (...args: unknown[]) => unknown;
}) {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const probe = opts.probeQoderTraeCliModels ?? vi.fn();
  const resolveBin =
    opts.resolveQoderTraeCliBinary ??
    vi.fn(() => ({ available: true, command: 'trae-cli', argsPrefix: [], family: 'trae', source: 'path' }));
  const deps: Record<string, unknown> = {
    electron: {
      app: { getPath: () => os.tmpdir(), getFileIcon: undefined },
      ipcMain: {
        handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
          handlers.set(channel, handler),
        on: () => undefined,
      },
      shell: { openExternal: vi.fn() },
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
      getProviderLoginUrl: () => undefined,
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
    './hub/providers/types': { parseProviderId },
    './hub/drivers/qoderTraeCli': {
      buildQoderTraeCliProbeEnv,
      probeQoderTraeCliModels: probe,
      qoderTraeFamilyOf,
      resolveQoderTraeCliBinary: resolveBin,
    },
    './hub/providerDelete': { deleteProviderForHub: vi.fn() },
    './hub/providerDiscovery': { discoverProviderModelsForHub: vi.fn() },
    './hub/providerPricing': { refreshProviderPricingForHub: vi.fn() },
    './hub/providerGroups': {
      ProviderGroupManager: class {
        constructor() {}
      },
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
    console,
    URL,
  });
  moduleObj.exports.registerCustomModelHandlers(() => opts.hub);
  const invoke = async (channel: string, ...args: unknown[]) => {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`No handler for ${channel}`);
    return handler({}, ...args);
  };
  return { invoke, probe, resolveBin };
}

describe('A3 — customIpc cli-probe', () => {
  it('passes resolved account env, updates provider models, and returns ok:true', async () => {
    const traeHome = path.join(os.tmpdir(), 'a3-acct-trae-global');
    const resolveAccountCliEnv = vi.fn(() => ({ traeHome, hasProfileAuth: true }));
    const updateProviderConfig = vi.fn(() => ({}));
    const broadcastState = vi.fn();
    const probe = vi.fn(() => ({
      available: true,
      binaryPath: 'trae-cli',
      models: ['trae-real'],
      modelDetails: [{ id: 'trae-real', available: true }],
    }));
    const fixture = loadCustomIpc({
      probeQoderTraeCliModels: probe,
      hub: {
        store: { updateProviderConfig },
        providerAccounts: { resolveAccountCliEnv },
        broadcastState,
      },
    });

    const result = await fixture.invoke('hub:provider-checkin-action', 'cli-probe', {
      providerId: 'trae-global',
    });
    expect(resolveAccountCliEnv).toHaveBeenCalledWith('trae-global');
    const passedEnv = (probe.mock.calls[0] as unknown[])[1] as NodeJS.ProcessEnv;
    expect(passedEnv.TRAE_HOME).toBe(traeHome);
    expect(passedEnv.TRAECLI_HOME).toBe(traeHome);
    expect(result).toMatchObject({ success: true, ok: true, family: 'trae', models: ['trae-real'] });
    expect(updateProviderConfig).toHaveBeenCalledWith(
      'trae-global',
      expect.objectContaining({
        models: [{ id: 'trae-real', context_window: 200000, available: true }],
        mergeMode: 'merge_preserve_manual',
      }),
    );
    expect(broadcastState).toHaveBeenCalledWith(true);
  });

  it('passes QODER_CONFIG_DIR for qoder providers', async () => {
    const configDir = path.join(os.tmpdir(), 'a3-acct-qoder-global');
    const resolveAccountCliEnv = vi.fn(() => ({ configDir, hasProfileAuth: true }));
    const probe = vi.fn(() => ({
      available: true,
      binaryPath: 'qodercli',
      models: ['qoder-real'],
      modelDetails: [{ id: 'qoder-real', available: true }],
    }));
    const fixture = loadCustomIpc({
      probeQoderTraeCliModels: probe,
      hub: {
        store: { updateProviderConfig: vi.fn(() => ({})) },
        providerAccounts: { resolveAccountCliEnv },
        broadcastState: vi.fn(),
      },
    });

    const result = await fixture.invoke('hub:provider-checkin-action', 'cli-probe', {
      providerId: 'qoder-global',
    });
    expect(resolveAccountCliEnv).toHaveBeenCalledWith('qoder-global');
    const passedEnv = (probe.mock.calls[0] as unknown[])[1] as NodeJS.ProcessEnv;
    expect(passedEnv.QODER_CONFIG_DIR).toBe(configDir);
    expect(result).toMatchObject({ success: true, ok: true, family: 'qoder' });
  });

  it('surfaces probe failure as ok:false without writing provider config', async () => {
    const updateProviderConfig = vi.fn();
    const probe = vi.fn(() => ({
      available: false,
      binaryPath: 'trae-cli',
      models: [],
      modelDetails: [],
      error: 'trae CLI binary not found (trae-cli). Install the official CLI and log in first.',
      errorCode: 'cli_not_found',
    }));
    const fixture = loadCustomIpc({
      probeQoderTraeCliModels: probe,
      hub: {
        store: { updateProviderConfig },
        providerAccounts: { resolveAccountCliEnv: vi.fn(() => undefined) },
        broadcastState: vi.fn(),
      },
    });

    const result = await fixture.invoke('hub:provider-checkin-action', 'cli-probe', {
      providerId: 'trae-global',
    });
    expect(result).toMatchObject({
      success: false,
      ok: false,
      family: 'trae',
      available: false,
      models: [],
      errorCode: 'cli_not_found',
    });
    expect((result as any).error).toMatch(/trae CLI binary not found/i);
    expect(updateProviderConfig).not.toHaveBeenCalled();
  });

  it('does not swallow config-write errors during cli-probe', async () => {
    const updateProviderConfig = vi.fn(() => {
      throw new Error('config write failed: disk full');
    });
    const probe = vi.fn(() => ({
      available: true,
      binaryPath: 'trae-cli',
      models: ['trae-real'],
      modelDetails: [{ id: 'trae-real', available: true }],
    }));
    const fixture = loadCustomIpc({
      probeQoderTraeCliModels: probe,
      hub: {
        store: { updateProviderConfig },
        providerAccounts: { resolveAccountCliEnv: vi.fn(() => undefined) },
        broadcastState: vi.fn(),
      },
    });

    const result = await fixture.invoke('hub:provider-checkin-action', 'cli-probe', {
      providerId: 'trae-global',
    });
    expect(result).toMatchObject({ success: false, ok: false, family: 'trae' });
    expect((result as any).error).toMatch(/config write failed: disk full/);
  });
});

describe('A3 — refresh-quota checkAllConnections includes trae-global with accurate labels', () => {
  it('reports both Trae CN and Trae Global with labels preserved', async () => {
    const visible = [
      { id: 'trae-cn', label: 'Trae CN', configured: false, category: 'cli', source: 'builtin' },
      { id: 'trae-global', label: 'Trae Global', configured: false, category: 'cli', source: 'builtin' },
      { id: 'trae-cn-alias', label: '', configured: false, category: 'cli', source: 'builtin' },
    ];
    const resolveBin = vi.fn(() => ({ available: true, command: 'trae-cli', argsPrefix: [], family: 'trae', source: 'path' }));
    const fixture = loadCustomIpc({
      resolveQoderTraeCliBinary: resolveBin,
      hub: {
        store: { getVisibleProviders: () => visible },
        providerAccounts: {
          listAccounts: () => [
            { providerId: 'trae-cn', accountKey: 'a-cn', providerId_: 'trae-cn', accountId: 'cn', label: 'CN' },
            { providerId: 'trae-global', accountKey: 'a-global', accountId: 'global', label: 'Global' },
          ],
        },
        providerCheckinScheduler: { getSnapshot: () => ({}) },
      },
    });

    const result = (await fixture.invoke('hub:refresh-quota', { checkAllConnections: true })) as any;
    expect(result.success).toBe(true);
    expect(result.ok).toBe(true);
    const ids = result.results.map((r: any) => r.providerId);
    expect(ids).toContain('trae-global');
    expect(ids).toContain('trae-cn');
    const cn = result.results.find((r: any) => r.providerId === 'trae-cn');
    const global = result.results.find((r: any) => r.providerId === 'trae-global');
    expect(cn).toMatchObject({ label: 'Trae CN', ok: true });
    expect(global).toMatchObject({ label: 'Trae Global', ok: true });
  });

  it('falls back to Trae CN / Trae Global labels when provider label is empty and preserves custom labels', async () => {
    const visible = [
      { id: 'trae-cn', label: '', configured: true, category: 'cli', source: 'builtin' },
      { id: 'trae-global', label: 'Custom Trae Label', configured: true, category: 'cli', source: 'builtin' },
    ];
    const fixture = loadCustomIpc({
      resolveQoderTraeCliBinary: vi.fn(() => ({ available: true, command: 'trae-cli', argsPrefix: [], family: 'trae', source: 'path' })),
      hub: {
        store: { getVisibleProviders: () => visible },
        providerAccounts: { listAccounts: () => [] },
        providerCheckinScheduler: { getSnapshot: () => ({}) },
      },
    });

    const result = (await fixture.invoke('hub:refresh-quota', { checkAllConnections: true })) as any;
    const cn = result.results.find((r: any) => r.providerId === 'trae-cn');
    const global = result.results.find((r: any) => r.providerId === 'trae-global');
    expect(cn.label).toBe('Trae CN');
    expect(global.label).toBe('Custom Trae Label');
  });
});
