/**
 * REQ-056 — TRAE desktop IDE Worker (CDP dispatch + local MCP callback) and
 * the generic `ide` provider kind. Covers config/selectors, MCP bridge auth and
 * tool contract, CDP session driver, worker manager single-flight/nudge/
 * circuit-breaker, Hub HTTP routes, TaskManager dispatch, HUD and IPC wiring.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { JSDOM } from 'jsdom';
import ts from 'typescript';
import { runInNewContext } from 'node:vm';
import {
  generateTraeLocalToken,
  loadOrCreateTraeWorkerConfig,
  rotateTraeWorkerTokenInFile,
  TraeSelectorStore,
  traeWorkerConfigPath,
  updateTraeWorkerConfigFile,
  validateTraeWorkerConfig,
} from '../hub/ide/config';
import { TRAE_MCP_TOOLS, TraeBridgeServer } from '../hub/ide/traeBridgeServer';
import {
  detectTraeLimitKind,
  stripPromptFromPageText,
  TraeCdpDriver,
  validateTraeWorkspaceMatch,
} from '../hub/ide/traeCdpDriver';
import {
  formatTraeSubmissionText,
  TraeWorkerManager,
  type TraeWorkerManagerOptions,
} from '../hub/ide/traeWorkerManager';
import {
  assertSelectorsDispatchable,
  buildTraeMcpConfigTemplate,
  createDefaultTraeSelectors,
  maskTraeToken,
  normalizeTraeSelectors,
  TRAE_BRIDGE_HOST,
  TRAE_DEFAULT_CDP_PORT,
  TRAE_DEFAULT_MCP_PORT,
  TraeWorkerError,
  wrapTraeTaskPrompt,
  type TraeSelectorsConfig,
} from '../hub/ide/types';
import { addProviderToConfigFile, getVisibleProviders, loadHubConfigs } from '../hub/config';
import { createHubRuntime, type HubRuntime } from '../hub/index';
import type { ProviderConfig, TiersConfigFile } from '../hub/types';
import { renderOverviewPanel, type ProviderCardDeps } from '../hud/overviewPanel';
import { renderHubPanel } from '../hud/providerCards';
import { createFloatingHub } from '../hud/floatingHub';
import type { HubPublicSnapshot, VisibleProviderSummary } from '../hud/types';

vi.setConfig({ testTimeout: 20000, hookTimeout: 20000 });

const tempDirs: string[] = [];
const runtimes: HubRuntime[] = [];
const cleanups: Array<() => void> = [];
const realFetch: typeof fetch = globalThis.fetch.bind(globalThis);

afterEach(async () => {
  while (cleanups.length) {
    try {
      cleanups.pop()!();
    } catch {
      /* ignore */
    }
  }
  for (const rt of runtimes.splice(0)) {
    try {
      await rt.stop();
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  vi.restoreAllMocks();
});

function makeTempDir(prefix = 'agy-req056-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Write a valid `trae-worker.json` with mcpPort=0 so each test binds an ephemeral port. */
function makeHubDirPort0(overrides: Record<string, unknown> = {}): { hubDir: string; token: string } {
  const hubDir = makeTempDir('agy-req056-hub-');
  const token = generateTraeLocalToken();
  fs.writeFileSync(
    path.join(hubDir, 'trae-worker.json'),
    JSON.stringify(
      {
        exePath: '',
        cdpPort: 9222,
        mcpPort: 0,
        localToken: token,
        selectorsPath: path.join(hubDir, 'trae-selectors.json'),
        ...overrides,
      },
      null,
      2,
    ),
    'utf8',
  );
  return { hubDir, token };
}

const VALID_SELECTORS: TraeSelectorsConfig = {
  targetTitleKeywords: ['TRAE'],
  actions: {
    newChat: ['.new-chat-btn'],
    chatInput: ['.chat-input'],
    sendButton: ['.send-btn'],
    stopButton: ['.stop-btn'],
  },
  lastReply: ['.reply-message'],
};

function makeTargets(overrides: Record<string, unknown> = {}) {
  return [
    {
      id: 'target-other',
      type: 'page',
      title: 'Some Other Window',
      url: 'https://example.invalid/',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/other',
    },
    {
      id: 'target-trae',
      type: 'page',
      title: 'TRAE - my-workspace',
      url: 'file:///C:/work/my-workspace',
      webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/trae',
      ...overrides,
    },
  ];
}

interface FakeCdpOptions {
  info?: () => { title: string; href: string; pathname: string };
  stopVisible?: () => boolean;
  sendFound?: () => boolean;
  newChatFound?: () => boolean;
  focusFound?: () => boolean;
  pageText?: () => string;
  lastReply?: () => string | null;
  onInsertText?: (text: string) => void;
}

function createFakeCdp(options: FakeCdpOptions = {}) {
  const state = {
    sockets: [] as Array<{ url: string }>,
    methods: [] as string[],
    insertedTexts: [] as string[],
    keyEvents: [] as Array<Record<string, unknown>>,
    evaluations: [] as string[],
  };
  class FakeWebSocket {
    url: string;
    readyState = 0;
    listeners: Record<string, Array<(ev: any) => void>> = {};
    constructor(url: string) {
      this.url = url;
      state.sockets.push({ url });
      setTimeout(() => {
        this.readyState = 1;
        this.emit('open', {});
      }, 0);
    }
    addEventListener(type: string, fn: (ev: any) => void) {
      (this.listeners[type] || (this.listeners[type] = [])).push(fn);
    }
    removeEventListener(type: string, fn: (ev: any) => void) {
      const list = this.listeners[type] || [];
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    private emit(type: string, ev: any) {
      for (const fn of [...(this.listeners[type] || [])]) {
        try {
          fn(ev);
        } catch {
          /* ignore listener errors */
        }
      }
    }
    send(raw: string) {
      const msg = JSON.parse(raw);
      state.methods.push(msg.method);
      let result: any = {};
      if (msg.method === 'Runtime.evaluate') {
        const expr = String(msg.params?.expression || '');
        state.evaluations.push(expr);
        let value: unknown = null;
        if (expr.includes('location.href')) {
          value =
            options.info?.() ??
            ({ title: 'TRAE - my-workspace', href: 'file:///C:/work/my-workspace', pathname: '/C:/work/my-workspace' } as const);
        } else if (expr.includes('isContentEditable')) {
          value = { found: options.focusFound ? options.focusFound() : true, tag: 'TEXTAREA' };
        } else if (expr.includes('scrollIntoView')) {
          if (expr.includes('.new-chat-btn')) {
            const found = options.newChatFound ? options.newChatFound() : true;
            value = found ? { found: true, disabled: false, tag: 'BUTTON' } : { found: false };
          } else if (expr.includes('.send-btn')) {
            const found = options.sendFound ? options.sendFound() : true;
            value = found ? { found: true, disabled: false, tag: 'BUTTON' } : { found: false };
          } else {
            value = { found: false };
          }
        } else if (expr.includes('querySelectorAll')) {
          value = options.lastReply ? options.lastReply() : null;
        } else if (expr.includes('document.querySelector(sels[i])')) {
          value = options.stopVisible ? options.stopVisible() : false;
        } else if (expr.includes('document.body')) {
          value = options.pageText ? options.pageText() : '';
        }
        result = { result: { value } };
      } else if (msg.method === 'Input.insertText') {
        const text = String(msg.params?.text ?? '');
        state.insertedTexts.push(text);
        options.onInsertText?.(text);
        result = {};
      } else if (msg.method === 'Input.dispatchKeyEvent') {
        state.keyEvents.push(msg.params || {});
        result = {};
      }
      setTimeout(() => {
        this.emit('message', { data: JSON.stringify({ id: msg.id, result }) });
      }, 0);
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.emit('close', {});
    }
  }
  return { WebSocketImpl: FakeWebSocket as unknown as new (url: string) => any, state };
}

function makeCdpFetch(targetProvider: () => unknown[] | 'error') {
  return vi.fn(async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : String(input?.url ?? input);
    if (url.includes('/json/list')) {
      const targets = targetProvider();
      if (targets === 'error') throw new Error('connect ECONNREFUSED 127.0.0.1');
      return new Response(JSON.stringify(targets), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return realFetch(input, init);
  }) as unknown as typeof fetch;
}

async function waitFor<T>(fn: () => T | undefined | false | null, timeoutMs = 3000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = fn();
    if (value) return value as T;
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function mcpPost(
  url: string,
  token: string,
  body: unknown,
): Promise<{ status: number; body: any }> {
  const res = await realFetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

async function mcpToolCall(
  url: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ status: number; isError: boolean; payload: any; raw: any }> {
  const out = await mcpPost(url, token, {
    jsonrpc: '2.0',
    id: 9,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  const result = out.body?.result;
  return {
    status: out.status,
    isError: result?.isError === true,
    payload: result?.content?.[0]?.text ? JSON.parse(result.content[0].text) : undefined,
    raw: out.body,
  };
}

// ───────────────────────────── Config + Selectors ─────────────────────────────

describe('REQ-056 TRAE worker config + hot-loaded selectors', () => {
  it('auto-generates and persists a random local token on first load and reuses it', () => {
    const hubDir = makeTempDir();
    const first = loadOrCreateTraeWorkerConfig(hubDir);
    expect(first.created).toBe(true);
    expect(first.changed).toBe(true);
    expect(first.config.localToken).toHaveLength(48);
    expect(first.config.cdpPort).toBe(TRAE_DEFAULT_CDP_PORT);
    expect(first.config.mcpPort).toBe(TRAE_DEFAULT_MCP_PORT);
    expect(first.config.lightweightMode).toBe(false);
    expect(first.config.userDataDir).toBeUndefined();
    expect(first.config.extensionsDir).toBeUndefined();
    expect(path.resolve(first.path)).toBe(path.resolve(traeWorkerConfigPath(hubDir)));
    expect(fs.existsSync(first.path)).toBe(true);

    const raw = JSON.parse(fs.readFileSync(first.path, 'utf8'));
    expect(raw.localToken).toBe(first.config.localToken);

    const second = loadOrCreateTraeWorkerConfig(hubDir);
    expect(second.created).toBe(false);
    expect(second.changed).toBe(false);
    expect(second.config.localToken).toBe(first.config.localToken);
  });

  it('validates config patch & rotate token; rejects invalid ports/fields', () => {
    const hubDir = makeTempDir();
    const initial = loadOrCreateTraeWorkerConfig(hubDir).config;

    const updated = updateTraeWorkerConfigFile(hubDir, {
      exePath: 'C:\\Apps\\TRAE\\TRAE.exe',
      cdpPort: 9333,
      mcpPort: 18999,
      lightweightMode: true,
      userDataDir: 'C:\\Apps\\TRAE\\profile',
      extensionsDir: 'C:\\Apps\\TRAE\\extensions',
    });
    expect(updated.config.exePath).toBe('C:\\Apps\\TRAE\\TRAE.exe');
    expect(updated.config.cdpPort).toBe(9333);
    expect(updated.config.mcpPort).toBe(18999);
    expect(updated.config.localToken).toBe(initial.localToken);
    expect(updated.config.lightweightMode).toBe(true);
    expect(updated.config.userDataDir).toBe('C:\\Apps\\TRAE\\profile');
    expect(updated.config.extensionsDir).toBe('C:\\Apps\\TRAE\\extensions');
    const cleared = updateTraeWorkerConfigFile(hubDir, { userDataDir: '', extensionsDir: '' });
    expect(cleared.config.userDataDir).toBeUndefined();
    expect(cleared.config.extensionsDir).toBeUndefined();

    expect(() => updateTraeWorkerConfigFile(hubDir, { cdpPort: 0 })).toThrow(/cdpPort/);
    expect(() => updateTraeWorkerConfigFile(hubDir, { mcpPort: 70000 })).toThrow(/mcpPort/);
    expect(() => updateTraeWorkerConfigFile(hubDir, { exePath: 123 as never })).toThrow(/exePath/);
    expect(() => updateTraeWorkerConfigFile(hubDir, { selectorsPath: '' })).toThrow(/selectorsPath/);
    expect(() => updateTraeWorkerConfigFile(hubDir, { lightweightMode: 'yes' as never })).toThrow(
      /lightweightMode/,
    );
    expect(() => updateTraeWorkerConfigFile(hubDir, { userDataDir: 123 as never })).toThrow(/userDataDir/);

    expect(() =>
      validateTraeWorkerConfig({ cdpPort: 70000 }, hubDir),
    ).toThrow(TraeWorkerError);
    try {
      validateTraeWorkerConfig({ mcpPort: -1 }, hubDir);
      throw new Error('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(TraeWorkerError);
      expect((error as TraeWorkerError).code).toBe('INVALID_CONFIG');
      expect((error as TraeWorkerError).status).toBe(400);
    }

    const rotated = rotateTraeWorkerTokenInFile(hubDir);
    expect(rotated.localToken).not.toBe(initial.localToken);
    expect(rotated.localToken).toHaveLength(48);
    const persisted = JSON.parse(fs.readFileSync(traeWorkerConfigPath(hubDir), 'utf8'));
    expect(persisted.localToken).toBe(rotated.localToken);
    expect(maskTraeToken(rotated.localToken)).toBe(
      `${rotated.localToken.slice(0, 4)}…${rotated.localToken.slice(-4)}`,
    );
    expect(maskTraeToken(rotated.localToken)).not.toContain(rotated.localToken);
  });

  it('selectors store creates default file, rejects invalid/non-dispatchable, hot reloads edits', async () => {
    const dir = makeTempDir();
    const file = path.join(dir, 'trae-selectors.json');
    const store = new TraeSelectorStore(file);

    const initialStatus = store.getStatus();
    expect(initialStatus.loaded).toBe(true);
    expect(initialStatus.ok).toBe(true);
    expect(initialStatus.counts).toEqual({ newChat: 0, chatInput: 0, sendButton: 0, stopButton: 0, lastReply: 0 });
    expect(fs.existsSync(file)).toBe(true);
    expect(() => store.getForDispatch()).toThrow(/chatInput/);

    expect(() => store.writeSelectors('{not-json')).toThrow(TraeWorkerError);
    expect(() => store.writeSelectors({ targetTitleKeywords: ['TRAE'], actions: { chatInput: 'nope' } })).toThrow(
      /must be an array of strings|must be/,
    );
    expect(() => normalizeTraeSelectors({ actions: {} })).toThrow(/targetTitleKeywords/);
    expect(() =>
      assertSelectorsDispatchable({
        targetTitleKeywords: ['TRAE'],
        actions: { newChat: [], chatInput: ['.x'], sendButton: [], stopButton: [] },
      }),
    ).toThrow(/sendButton/);

    const saved = store.writeSelectors(VALID_SELECTORS as unknown as Record<string, unknown>);
    expect(saved.actions.chatInput).toEqual(['.chat-input']);
    const status = store.getStatus();
    expect(status.ok).toBe(true);
    expect(status.counts).toEqual({ newChat: 1, chatInput: 1, sendButton: 1, stopButton: 1, lastReply: 1 });
    expect(store.getForDispatch().actions.sendButton).toEqual(['.send-btn']);

    // Direct external edit with a different size must hot-reload via mtime/size signature.
    const edited: TraeSelectorsConfig = {
      targetTitleKeywords: ['TRAE', 'TraeCN'],
      actions: {
        newChat: ['.nc-1', '.nc-2'],
        chatInput: ['.ci-1'],
        sendButton: ['.sb-1'],
        stopButton: [],
      },
      lastReply: ['.lr-1', '.lr-2'],
    };
    fs.writeFileSync(file, JSON.stringify(edited, null, 2), 'utf8');
    const reloaded = store.getForDispatch();
    expect(reloaded.targetTitleKeywords).toEqual(['TRAE', 'TraeCN']);
    expect(reloaded.actions.newChat).toEqual(['.nc-1', '.nc-2']);
    expect(store.getStatus().counts.lastReply).toBe(2);

    // Invalid external edit surfaces error and refuses dispatch.
    fs.writeFileSync(file, '{"targetTitleKeywords":["TRAE"],"actions":{"chatInput":["unterminated}', 'utf8');
    const broken = store.getStatus();
    expect(broken.ok).toBe(false);
    expect(broken.error).toBeTruthy();
    expect(() => store.getForDispatch()).toThrow(/trae-selectors\.json invalid/);

    // Writing valid content via store recovers immediately.
    store.writeSelectors(VALID_SELECTORS as unknown as Record<string, unknown>);
    expect(store.getStatus().ok).toBe(true);
    expect(store.getStatus().loaded).toBe(true);
  });
});

// ───────────────────────────── MCP Bridge ─────────────────────────────

describe('REQ-056 TraeBridgeServer MCP contract', () => {
  async function startBridge(nowFn?: () => number) {
    const token = generateTraeLocalToken();
    const progressEvents: Array<{ taskId: string; stage: string; note?: string }> = [];
    const submitEvents: Array<{ taskId: string; status: string }> = [];
    const bridge = new TraeBridgeServer({
      port: 0,
      ...(nowFn ? { now: nowFn } : {}),
      getToken: () => token,
      onProgress: (pending, update) => {
        progressEvents.push({ taskId: pending.taskId, stage: update.stage, ...(update.note ? { note: update.note } : {}) });
      },
      onSubmit: (submission) => {
        submitEvents.push({ taskId: submission.task_id, status: submission.status });
      },
    });
    const port = await bridge.start();
    cleanups.push(() => {
      void bridge.stop();
    });
    return { bridge, token, port, url: `http://${TRAE_BRIDGE_HOST}:${port}/mcp`, progressEvents, submitEvents };
  }

  it('binds loopback, enforces Bearer auth, and speaks Streamable HTTP JSON-RPC', async () => {
    const { bridge, token, url } = await startBridge();
    expect(bridge.isListening()).toBe(true);
    expect(bridge.getPort()).toBeGreaterThan(0);

    // Unauthenticated / wrong token / missing header -> 401.
    const noAuth = await realFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(noAuth.status).toBe(401);
    const wrong = await mcpPost(url, 'x'.repeat(48), { jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe(-32001);

    // Authenticated GET is rejected with 405 + Allow: POST (no SSE stream).
    const getRes = await realFetch(url, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get('allow')).toBe('POST');
    await getRes.text();

    const init = await mcpPost(url, token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    });
    expect(init.status).toBe(200);
    expect(init.body.result.serverInfo.name).toBe('ag_trae_bridge');
    expect(init.body.result.capabilities.tools).toBeTruthy();

    const list = await mcpPost(url, token, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(list.status).toBe(200);
    const toolNames = list.body.result.tools.map((t: any) => t.name);
    expect(toolNames).toEqual(['report_progress', 'submit_result']);
    expect(TRAE_MCP_TOOLS.map((t) => t.name)).toEqual(['report_progress', 'submit_result']);
    const submitSchema = list.body.result.tools.find((t: any) => t.name === 'submit_result');
    expect(submitSchema.inputSchema.properties.status.enum).toEqual([
      'success',
      'partial',
      'failed',
      'blocked',
    ]);
    expect(submitSchema.inputSchema.required).toEqual(['task_id', 'status', 'summary']);

    const unknownMethod = await mcpPost(url, token, { jsonrpc: '2.0', id: 3, method: 'unknown/method' });
    expect(unknownMethod.body.error.code).toBe(-32601);

    const notif = await mcpPost(url, token, { jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(notif.status).toBe(202);

    const batch = await mcpPost(url, token, [
      { jsonrpc: '2.0', id: 4, method: 'ping' },
      { jsonrpc: '2.0', id: 5, method: 'resources/list' },
    ]);
    expect(batch.status).toBe(200);
    expect(Array.isArray(batch.body)).toBe(true);
    expect(batch.body).toHaveLength(2);

    const emptyBatch = await mcpPost(url, token, []);
    expect(emptyBatch.status).toBe(400);

    const missingRoute = await realFetch(url.replace('/mcp', '/other'), {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: '{}',
    });
    expect(missingRoute.status).toBe(404);
    await missingRoute.text();

    const badJson = await realFetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: '{bad',
    });
    expect(badJson.status).toBe(400);
    await badJson.json();
  });

  it('resolves pending tasks through report_progress + submit_result and returns explicit errors for unknown/duplicate/expired ids', async () => {
    let now = 1_000_000;
    const { bridge, token, url, progressEvents, submitEvents } = await startBridge(() => now);
    const pending = bridge.registerPendingTask('task-alpha', { providerId: 'trae_ide', modelId: 'trae-ide' });
    expect(bridge.getPendingCount()).toBe(1);
    expect(pending.stage).toBe('dispatched');
    expect(pending.lastHeartbeatAt).toBe(1_000_000);
    expect(() => bridge.registerPendingTask('task-alpha')).toThrow(/already pending/);
    expect(() => bridge.registerPendingTask('')).toThrow(/required/);

    // report_progress refreshes heartbeat/stage/note.
    now += 5000;
    const progress = await mcpToolCall(url, token, 'report_progress', {
      task_id: 'task-alpha',
      stage: 'editing',
      note: 'applying patch',
    });
    expect(progress.status).toBe(200);
    expect(progress.isError).toBe(false);
    expect(progress.payload).toMatchObject({ ok: true, task_id: 'task-alpha', stage: 'editing' });
    expect(pending.stage).toBe('editing');
    expect(pending.note).toBe('applying patch');
    expect(pending.lastHeartbeatAt).toBe(1_005_000);
    expect(progressEvents).toEqual([{ taskId: 'task-alpha', stage: 'editing', note: 'applying patch' }]);

    // Unknown task & invalid args produce explicit payload + isError (HTTP 200, no crash).
    const unknownProgress = await mcpToolCall(url, token, 'report_progress', { task_id: 'nope', stage: 'x' });
    expect(unknownProgress.status).toBe(200);
    expect(unknownProgress.isError).toBe(true);
    expect(unknownProgress.payload).toMatchObject({ ok: false, error: 'UNKNOWN_OR_EXPIRED_TASK', task_id: 'nope' });

    const missingStage = await mcpToolCall(url, token, 'report_progress', { task_id: 'task-alpha' });
    expect(missingStage.isError).toBe(true);
    expect(missingStage.payload.error).toBe('INVALID_ARGUMENTS');

    const badStatus = await mcpToolCall(url, token, 'submit_result', {
      task_id: 'task-alpha',
      status: 'done',
      summary: 'x',
      changed_files: [],
      verification: '',
      error_detail: '',
    });
    expect(badStatus.isError).toBe(true);
    expect(badStatus.payload.error).toBe('INVALID_STATUS');
    expect(bridge.getPendingCount()).toBe(1);

    const missingSummary = await mcpToolCall(url, token, 'submit_result', {
      task_id: 'task-alpha',
      status: 'success',
      summary: '   ',
      changed_files: [],
      verification: '',
      error_detail: '',
    });
    expect(missingSummary.payload.error).toBe('INVALID_ARGUMENTS');

    const badFiles = await mcpToolCall(url, token, 'submit_result', {
      task_id: 'task-alpha',
      status: 'success',
      summary: 'done',
      changed_files: 'a.ts',
      verification: '',
      error_detail: '',
    });
    expect(badFiles.payload.error).toBe('INVALID_ARGUMENTS');

    const unknownTool = await mcpPost(url, token, {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'delete_everything', arguments: {} },
    });
    expect(unknownTool.body.error.code).toBe(-32602);
    expect(unknownTool.body.error.data.availableTools).toEqual(['report_progress', 'submit_result']);

    const submitted = await mcpToolCall(url, token, 'submit_result', {
      task_id: 'task-alpha',
      status: 'success',
      summary: 'Fixed the bug',
      changed_files: ['src/a.ts', ' src/b.ts '],
      verification: 'npm test: pass',
      error_detail: '',
    });
    expect(submitted.isError).toBe(false);
    expect(submitted.payload).toMatchObject({ ok: true, accepted: true, task_id: 'task-alpha', status: 'success' });
    expect(submitEvents).toEqual([{ taskId: 'task-alpha', status: 'success' }]);
    expect(bridge.getPendingCount()).toBe(0);

    const resolved = await pending.promise;
    expect(resolved).toEqual({
      task_id: 'task-alpha',
      status: 'success',
      summary: 'Fixed the bug',
      changed_files: ['src/a.ts', 'src/b.ts'],
      verification: 'npm test: pass',
      error_detail: '',
    });
    expect(formatTraeSubmissionText(resolved)).toContain('TRAE IDE subagent success');
    expect(formatTraeSubmissionText(resolved)).toContain('- src/a.ts');

    // Duplicate callback -> TASK_ALREADY_COMPLETED; no crash.
    const duplicate = await mcpToolCall(url, token, 'submit_result', {
      task_id: 'task-alpha',
      status: 'success',
      summary: 'again',
      changed_files: [],
      verification: '',
      error_detail: '',
    });
    expect(duplicate.status).toBe(200);
    expect(duplicate.isError).toBe(true);
    expect(duplicate.payload).toMatchObject({ ok: false, error: 'TASK_ALREADY_COMPLETED', task_id: 'task-alpha' });
    const afterDone = await mcpToolCall(url, token, 'report_progress', { task_id: 'task-alpha', stage: 'late' });
    expect(afterDone.isError).toBe(true);
    expect(afterDone.payload.error).toBe('TASK_ALREADY_COMPLETED');

    // Expired pending -> UNKNOWN_OR_EXPIRED_TASK.
    bridge.registerPendingTask('task-expired');
    const expired = bridge.expirePending('task-expired', 'timeout');
    expect(expired?.taskId).toBe('task-expired');
    const late = await mcpToolCall(url, token, 'submit_result', {
      task_id: 'task-expired',
      status: 'success',
      summary: 'late',
      changed_files: [],
      verification: '',
      error_detail: '',
    });
    expect(late.isError).toBe(true);
    expect(late.payload.error).toBe('UNKNOWN_OR_EXPIRED_TASK');

    // cancelPending rejects the promise (used by stop/abort).
    const cancelled = bridge.registerPendingTask('task-cancel');
    expect(bridge.cancelPending('task-cancel', new Error('aborted'))).toBe(true);
    await expect(cancelled.promise).rejects.toThrow('aborted');
    expect(bridge.cancelPending('task-cancel', new Error('again'))).toBe(false);
  });
});

// ───────────────────────────── CDP Driver ─────────────────────────────

describe('REQ-056 TraeCdpDriver contract', () => {
  it('validates workspace match, strips prompt, detects quota/rate-limit keywords', () => {
    expect(validateTraeWorkspaceMatch('C:\\work\\my-workspace', {
      title: 'TRAE - my-workspace',
      href: '',
      pathname: '/',
    })).toEqual({ ok: true });
    expect(validateTraeWorkspaceMatch('C:\\work\\my-workspace', {
      title: 'TRAE',
      href: 'file:///C:/work/my-workspace/src',
      pathname: '/',
    })).toEqual({ ok: true });
    expect(validateTraeWorkspaceMatch('C:\\work\\my-workspace', {
      title: 'TRAE',
      href: 'https://trae.ai/',
      pathname: '/C:/work/my-workspace',
    })).toEqual({ ok: true });
    const mismatch = validateTraeWorkspaceMatch('C:\\work\\my-workspace', {
      title: 'TRAE - other-repo',
      href: 'file:///C:/work/other-repo',
      pathname: '/C:/work/other-repo',
    });
    expect(mismatch.ok).toBe(false);
    expect((mismatch as { expected: string }).expected).toBe('C:\\work\\my-workspace');
    expect(() => validateTraeWorkspaceMatch('   ', { title: '', href: '', pathname: '' })).toThrow(/workspace_path/);

    expect(detectTraeLimitKind('You have reached your free limit for today')).toBe('quota_exhausted');
    expect(detectTraeLimitKind('Insufficient credits to continue')).toBe('quota_exhausted');
    expect(detectTraeLimitKind('当前账号余额不足，请充值')).toBe('quota_exhausted');
    expect(detectTraeLimitKind('免费额度已用尽，请稍后再试')).toBe('quota_exhausted');
    expect(detectTraeLimitKind('Rate limit exceeded, too many requests')).toBe('rate_limit');
    expect(detectTraeLimitKind('请求过于频繁，触发限流')).toBe('rate_limit');
    expect(detectTraeLimitKind('All good. Task complete.')).toBeNull();
    expect(detectTraeLimitKind('   ')).toBeNull();

    const prompt = wrapTraeTaskPrompt({
      taskId: 't-9',
      workspacePath: 'C:\\work\\my-workspace',
      allowedFiles: ['src/a.ts', 'src/b.ts'],
      taskPrompt: 'Fix the bug',
    });
    expect(prompt).toContain('[ANTIGRAVITY_SUBAGENT_TASK]\ntask_id: t-9\nworkspace: C:\\work\\my-workspace\nscope_limit: src/a.ts, src/b.ts');
    expect(prompt).toContain('### 任务要求\nFix the bug');
    expect(prompt).toContain('### 强制交付规则\n完成后或遇到阻塞时，必须调用 MCP 工具 ag_trae_bridge.submit_result，原样传入 task_id="t-9"');
    expect(wrapTraeTaskPrompt({ taskId: 't-1', workspacePath: '/w', taskPrompt: 'p' })).toContain('scope_limit: (workspace)');

    expect(stripPromptFromPageText(`before ${prompt} after`, prompt)).not.toContain('ANTIGRAVITY_SUBAGENT_TASK');
    expect(stripPromptFromPageText('x ANTIGRAVITY_SUBAGENT_TASK y', 'ANTIGRAVITY_SUBAGENT_TASK'))
      .not.toContain('ANTIGRAVITY_SUBAGENT_TASK');
    expect(stripPromptFromPageText('plain', '')).toBe('plain');
  });

  it('lists targets, matches title keywords, and rejects title/connection errors', async () => {
    const fakeCdp = createFakeCdp();
    let targetMode: 'ok' | 'error' | 'empty' = 'ok';
    const fetchImpl = makeCdpFetch(() => {
      if (targetMode === 'error') return 'error';
      if (targetMode === 'empty') return [];
      return makeTargets();
    });
    const driver = new TraeCdpDriver({
      cdpPort: 9222,
      getSelectors: () => VALID_SELECTORS,
      fetchImpl,
      webSocketImpl: fakeCdp.WebSocketImpl,
      settleMs: 0,
    });

    const targets = await driver.listTargets();
    expect(targets).toHaveLength(2);
    const picked = driver.pickTarget(targets, ['trae']);
    expect(picked.title).toBe('TRAE - my-workspace');
    expect(picked.webSocketDebuggerUrl).toContain('/devtools/page/trae');
    const probe = await driver.probe();
    expect(probe.ok).toBe(true);
    expect(probe.targetTitle).toBe('TRAE - my-workspace');

    expect(() => driver.pickTarget(targets, ['NoSuchTitle'])).toThrow(/targetTitleKeywords/);
    try {
      driver.pickTarget(targets, ['NoSuchTitle']);
    } catch (error) {
      expect((error as TraeWorkerError).code).toBe('TARGET_NOT_FOUND');
      expect((error as TraeWorkerError).status).toBe(503);
    }

    targetMode = 'error';
    await expect(driver.listTargets()).rejects.toMatchObject({ code: 'CDP_UNAVAILABLE', status: 503 });
    targetMode = 'empty';
    await expect(driver.probe()).rejects.toMatchObject({ code: 'TARGET_NOT_FOUND', status: 503 });
  });

  it('opens a session only when workspace matches and dispatches newChat -> focus -> insertText -> sendButton', async () => {
    const fakeCdp = createFakeCdp({
      sendFound: () => true,
      pageText: () => 'reply text ' + 'A'.repeat(10),
      lastReply: () => 'ANTIGRAVITY final reply',
    });
    const fetchImpl = makeCdpFetch(() => makeTargets());
    const driver = new TraeCdpDriver({
      cdpPort: 9222,
      getSelectors: () => VALID_SELECTORS,
      fetchImpl,
      webSocketImpl: fakeCdp.WebSocketImpl,
      settleMs: 0,
    });

    // Mismatched workspace is rejected before any input injection.
    await expect(driver.openSession('C:\\work\\unrelated-repo')).rejects.toMatchObject({
      code: 'WORKSPACE_MISMATCH',
      status: 409,
    });
    await expect(driver.openSession('')).rejects.toMatchObject({ code: 'WORKSPACE_REQUIRED', status: 422 });
    expect(fakeCdp.state.methods).not.toContain('Input.insertText');

    const session = await driver.openSession('C:\\work\\my-workspace');
    expect(session.target.title).toBe('TRAE - my-workspace');
    const out = await session.dispatch({
      taskId: 'task-dispatch',
      workspacePath: 'C:\\work\\my-workspace',
      allowedFiles: ['src/a.ts'],
      prompt: 'Refactor the parser',
    });
    expect(out.method).toBe('clicked');
    expect(out.newChatClicked).toBe(true);
    expect(out.wrappedPrompt).toContain('task_id: task-dispatch');
    expect(out.wrappedPrompt).toContain('scope_limit: src/a.ts');
    expect(out.wrappedPrompt).toContain('Refactor the parser');

    expect(fakeCdp.state.insertedTexts).toEqual([out.wrappedPrompt]);
    const methods = fakeCdp.state.methods;
    expect(methods[0]).toBe('Runtime.evaluate'); // location info check
    const insertIdx = methods.indexOf('Input.insertText');
    const lastEvalIdx = methods.lastIndexOf('Runtime.evaluate');
    expect(insertIdx).toBeGreaterThan(0);
    expect(lastEvalIdx).toBeGreaterThan(insertIdx);
    expect(fakeCdp.state.evaluations[fakeCdp.state.evaluations.length - 1]).toContain('.send-btn');
    expect(fakeCdp.state.keyEvents).toHaveLength(0);

    // Send button disabled -> Enter key fallback.
    const enterCdp = createFakeCdp({
      sendFound: () => false,
      pageText: () => 'enter fallback reply',
    });
    const enterDriver = new TraeCdpDriver({
      cdpPort: 9222,
      getSelectors: () => VALID_SELECTORS,
      fetchImpl,
      webSocketImpl: enterCdp.WebSocketImpl,
      settleMs: 0,
    });
    const enterSession = await enterDriver.openSession('C:\\work\\my-workspace');
    const enterOut = await enterSession.dispatch({
      taskId: 'task-enter',
      workspacePath: 'C:\\work\\my-workspace',
      prompt: 'Use enter fallback',
    });
    expect(enterOut.method).toBe('enter');
    expect(enterCdp.state.keyEvents.map((k) => k.key)).toEqual(['Enter', 'Enter']);
    expect(enterCdp.state.keyEvents.map((k) => k.type)).toEqual(['keyDown', 'keyUp']);
    expect(enterCdp.state.insertedTexts[0]).toContain('task_id: task-enter');

    // Nudge uses Input.insertText and includes task_id + submit_result instruction.
    await session.sendNudge('task-dispatch');
    expect(fakeCdp.state.insertedTexts).toHaveLength(2);
    expect(fakeCdp.state.insertedTexts[1]).toContain('task_id="task-dispatch"');
    expect(fakeCdp.state.insertedTexts[1]).toContain('ag_trae_bridge.submit_result');

    // stopButton, sanitized page text, last reply scraping.
    expect(await session.hasStopButton()).toBe(false);
    const pageText = await session.readSanitizedPageText();
    expect(pageText).not.toContain('ANTIGRAVITY_SUBAGENT_TASK');
    expect(pageText).toContain('reply text');
    expect(await session.readLastReplyText()).toBe('ANTIGRAVITY final reply');
    expect(await enterSession.readLastReplyText()).toBe('enter fallback reply');
    session.close();
    enterSession.close();
  });

  it('requires chatInput/sendButton selectors and reports missing chat input as DISPATCH_FAILED', async () => {
    const fakeCdp = createFakeCdp({ focusFound: () => false });
    const fetchImpl = makeCdpFetch(() => makeTargets());
    const driver = new TraeCdpDriver({
      cdpPort: 9222,
      getSelectors: () => VALID_SELECTORS,
      fetchImpl,
      webSocketImpl: fakeCdp.WebSocketImpl,
      settleMs: 0,
    });
    const session = await driver.openSession('C:\\work\\my-workspace');
    await expect(
      session.dispatch({ taskId: 't-miss', workspacePath: 'C:\\work\\my-workspace', prompt: 'p' }),
    ).rejects.toMatchObject({ code: 'DISPATCH_FAILED', status: 502 });
    expect(fakeCdp.state.insertedTexts).toHaveLength(0);
    session.close();

    const emptySelectors: TraeSelectorsConfig = createDefaultTraeSelectors();
    expect(() => assertSelectorsDispatchable(normalizeTraeSelectors(emptySelectors))).toThrow(
      /chatInput/,
    );
    expect(buildTraeMcpConfigTemplate(18765, 'tok')).toEqual({
      mcpServers: {
        ag_trae_bridge: {
          url: 'http://127.0.0.1:18765/mcp',
          headers: { Authorization: 'Bearer tok' },
        },
      },
    });
  });
});

// ───────────────────────────── Worker Manager ─────────────────────────────

function makeManager(
  hubDir: string,
  fakeCdp: { WebSocketImpl: new (url: string) => any },
  fetchImpl: typeof fetch,
  extra: Partial<TraeWorkerManagerOptions> = {},
): TraeWorkerManager {
  return new TraeWorkerManager({
    hubDir,
    nudgeAfterMs: 80,
    secondTimeoutMs: 80,
    monitorIntervalMs: 5,
    requestTimeoutMs: 1500,
    cooldownSec: 60,
    quotaCooldownSec: 90,
    fetchImpl,
    webSocketImpl: fakeCdp.WebSocketImpl,
    ...extra,
  });
}

describe('REQ-056 TraeWorkerManager lifecycle, callbacks, queue, timeout and cooldown', () => {
  it('starts loopback bridge, dispatches through CDP, resolves via callbacks and keeps tokens masked', async () => {
    const { hubDir, token } = makeHubDirPort0();
    const fakeCdp = createFakeCdp({ sendFound: () => true, pageText: () => 'idle page' });
    const fetchImpl = makeCdpFetch(() => makeTargets());
    const manager = makeManager(hubDir, fakeCdp, fetchImpl, {
      nudgeAfterMs: 300,
      secondTimeoutMs: 300,
    });
    cleanups.push(() => {
      void manager.stop();
    });

    expect(await manager.start()).toBe(true);
    manager.saveSelectors(VALID_SELECTORS);

    const started = manager.getPublicStatus();
    expect(started.listening).toBe(true);
    expect(started.state).toBe('idle');
    expect(started.singleFlight).toBe(true);
    expect(started.host).toBe('127.0.0.1');
    expect(started.bridgeUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(started.cdpUrl).toBe('http://127.0.0.1:9222');
    expect(started.hasLocalToken).toBe(true);
    expect(started.tokenMasked).toBe(maskTraeToken(token));
    expect(JSON.stringify(started)).not.toContain(token);
    expect(JSON.stringify(manager.getConfigPublic())).not.toContain(token);
    expect(manager.getConfigPublic()).not.toHaveProperty('localToken');

    const progressEvents: Array<{ stage: string; note?: string }> = [];
    const runPromise = manager.runTask({
      taskId: 'task-happy-1',
      providerId: 'trae_ide',
      modelId: 'trae-ide',
      prompt: 'Fix the parser bug',
      workspacePath: 'C:\\work\\my-workspace',
      allowedFiles: ['src/a.ts', 'src/b.ts'],
      onProgress: (p) => progressEvents.push({ stage: p.stage, ...(p.note ? { note: p.note } : {}) }),
    });

    const promptText = await waitFor(() =>
      fakeCdp.state.insertedTexts.find((t) => t.includes('task-happy-1')),
    );
    expect(promptText).toContain('[ANTIGRAVITY_SUBAGENT_TASK]');
    expect(promptText).toContain('task_id: task-happy-1');
    expect(promptText).toContain('workspace: C:\\work\\my-workspace');
    expect(promptText).toContain('scope_limit: src/a.ts, src/b.ts');
    expect(promptText).toContain('### 任务要求\nFix the parser bug');
    expect(promptText).toContain('ag_trae_bridge.submit_result');
    expect(promptText).toContain('task_id="task-happy-1"');
    expect(fakeCdp.state.methods).toContain('Input.insertText');

    const running = await waitFor(() => {
      const pub = manager.getPublicStatus();
      return pub.activeTask?.stage === 'waiting_callback' ? pub : null;
    });
    expect(running.state).toBe('running');
    expect(running.activeTask).toMatchObject({
      taskId: 'task-happy-1',
      providerId: 'trae_ide',
      modelId: 'trae-ide',
      stage: 'waiting_callback',
    });

    const progress = await mcpToolCall(manager.bridgeUrl(), token, 'report_progress', {
      task_id: 'task-happy-1',
      stage: 'editing',
      note: 'updating parser',
    });
    expect(progress.isError).toBe(false);
    expect(progressEvents).toContainEqual({ stage: 'editing', note: 'updating parser' });
    expect(manager.getPublicStatus().activeTask).toMatchObject({
      taskId: 'task-happy-1',
      stage: 'editing',
      note: 'updating parser',
    });

    const submitted = await mcpToolCall(manager.bridgeUrl(), token, 'submit_result', {
      task_id: 'task-happy-1',
      status: 'success',
      summary: 'Fixed parser bug',
      changed_files: ['src/a.ts'],
      verification: 'vitest run: pass',
      error_detail: '',
    });
    expect(submitted.isError).toBe(false);

    const result = await runPromise;
    expect(result).toMatchObject({
      taskId: 'task-happy-1',
      status: 'success',
      summary: 'Fixed parser bug',
      changedFiles: ['src/a.ts'],
      verification: 'vitest run: pass',
      nudgeSent: false,
      callbackTimedOut: false,
    });
    expect(result.text).toContain('TRAE IDE subagent success');
    expect(result.text).toContain('Summary: Fixed parser bug');

    const after = manager.getPublicStatus();
    expect(after.state).toBe('idle');
    expect(after.activeTask).toBeNull();
    expect(after.timeoutStreak).toBe(0);
    expect(after.lastSubmission).toMatchObject({
      taskId: 'task-happy-1',
      status: 'success',
      summary: 'Fixed parser bug',
      changedFiles: ['src/a.ts'],
    });
    expect(JSON.stringify(after)).not.toContain(token);

    // Explicit copy/config template is the only surface with the raw token.
    const template = manager.getMcpConfigTemplate();
    expect(template.mcpServers.ag_trae_bridge.url).toBe(manager.bridgeUrl());
    expect(template.mcpServers.ag_trae_bridge.headers.Authorization).toBe(`Bearer ${token}`);
    expect(JSON.parse(manager.getMcpConfigJson())).toEqual(template);

    // Token rotation invalidates the old bearer immediately.
    manager.rotateToken();
    const rotatedToken = loadOrCreateTraeWorkerConfig(hubDir).config.localToken;
    expect(rotatedToken).not.toBe(token);
    const oldPing = await mcpPost(manager.bridgeUrl(), token, { jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(oldPing.status).toBe(401);
    const newPing = await mcpPost(manager.bridgeUrl(), rotatedToken, { jsonrpc: '2.0', id: 2, method: 'ping' });
    expect(newPing.status).toBe(200);
    expect(JSON.stringify(manager.getPublicStatus())).not.toContain(rotatedToken);
    expect(manager.getPublicStatus().tokenMasked).toBe(maskTraeToken(rotatedToken));
  });

  it('selfCheck verifies CDP, own MCP tools and dispatchable selectors', async () => {
    const { hubDir } = makeHubDirPort0();
    const fakeCdp = createFakeCdp();
    const fetchImpl = makeCdpFetch(() => makeTargets());
    const manager = makeManager(hubDir, fakeCdp, fetchImpl);
    cleanups.push(() => {
      void manager.stop();
    });
    expect(await manager.start()).toBe(true);

    const before = await manager.selfCheck();
    expect(before.ok).toBe(false);
    expect(before.cdp.ok).toBe(true);
    expect(before.cdp.targetTitle).toBe('TRAE - my-workspace');
    expect(before.mcp.ok).toBe(true);
    expect(before.mcp.tools).toEqual(['report_progress', 'submit_result']);
    expect(before.selectors.ok).toBe(false);
    expect(before.selectors.error).toMatch(/chatInput|sendButton/);
    expect(manager.getPublicStatus().lastSelfCheck).toEqual(before);

    manager.saveSelectors(VALID_SELECTORS);
    const after = await manager.selfCheck();
    expect(after.ok).toBe(true);
    expect(after.cdp.ok).toBe(true);
    expect(after.mcp.ok).toBe(true);
    expect(after.selectors.ok).toBe(true);
    expect(after.selectors.counts?.chatInput).toBe(1);
  });

  it('enforces a single-flight mutex with FIFO queueing for concurrent tasks', async () => {
    const { hubDir, token } = makeHubDirPort0();
    const fakeCdp = createFakeCdp({ sendFound: () => true, pageText: () => 'idle page' });
    const fetchImpl = makeCdpFetch(() => makeTargets());
    const manager = makeManager(hubDir, fakeCdp, fetchImpl, {
      nudgeAfterMs: 400,
      secondTimeoutMs: 400,
    });
    cleanups.push(() => {
      void manager.stop();
    });
    await manager.start();
    manager.saveSelectors(VALID_SELECTORS);

    const order: string[] = [];
    const runA = manager
      .runTask({
        taskId: 'task-a',
        providerId: 'trae_ide',
        modelId: 'trae-ide',
        prompt: 'Work A',
        workspacePath: 'C:\\work\\my-workspace',
      })
      .then((r) => {
        order.push(`resolved:${r.taskId}`);
        return r;
      });
    await waitFor(() => fakeCdp.state.insertedTexts.find((t) => t.includes('task_id: task-a')));

    const runB = manager
      .runTask({
        taskId: 'task-b',
        providerId: 'trae_ide',
        modelId: 'trae-ide',
        prompt: 'Work B',
        workspacePath: 'C:\\work\\my-workspace',
      })
      .then((r) => {
        order.push(`resolved:${r.taskId}`);
        return r;
      });

    await waitFor(() => manager.getPublicStatus().queueLength === 1);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(fakeCdp.state.insertedTexts).toHaveLength(1);
    expect(fakeCdp.state.insertedTexts[0]).toContain('task_id: task-a');

    const subA = await mcpToolCall(manager.bridgeUrl(), token, 'submit_result', {
      task_id: 'task-a',
      status: 'success',
      summary: 'A done',
      changed_files: [],
      verification: '',
      error_detail: '',
    });
    expect(subA.isError).toBe(false);
    const resA = await runA;
    expect(resA.status).toBe('success');

    await waitFor(() => fakeCdp.state.insertedTexts.length >= 2);
    expect(fakeCdp.state.insertedTexts[1]).toContain('task_id: task-b');
    expect(fakeCdp.state.insertedTexts[1]).toContain('Work B');
    expect(manager.getPublicStatus().activeTask?.taskId).toBe('task-b');

    const subB = await mcpToolCall(manager.bridgeUrl(), token, 'submit_result', {
      task_id: 'task-b',
      status: 'success',
      summary: 'B done',
      changed_files: ['src/b.ts'],
      verification: '',
      error_detail: '',
    });
    expect(subB.isError).toBe(false);
    const resB = await runB;
    expect(resB.status).toBe('success');
    expect(order).toEqual(['resolved:task-a', 'resolved:task-b']);
    expect(manager.getPublicStatus()).toMatchObject({ queueLength: 0, activeTask: null, state: 'idle' });
  });

  it('nudges once when stopButton disappears, falls back to scraped partial, and cools down after 2 timeouts', async () => {
    const { hubDir, token } = makeHubDirPort0();
    const reply = 'Latest assistant reply that was never submitted';
    const fakeCdp = createFakeCdp({
      sendFound: () => true,
      stopVisible: () => false,
      pageText: () => reply,
      lastReply: () => reply,
    });
    const fetchImpl = makeCdpFetch(() => makeTargets());
    const manager = makeManager(hubDir, fakeCdp, fetchImpl, {
      nudgeAfterMs: 35,
      secondTimeoutMs: 35,
      monitorIntervalMs: 5,
      requestTimeoutMs: 3000,
      cooldownSec: 60,
    });
    cleanups.push(() => {
      void manager.stop();
    });
    await manager.start();
    manager.saveSelectors(VALID_SELECTORS);

    const first = await manager.runTask({
      taskId: 'task-timeout-1',
      providerId: 'trae_ide',
      modelId: 'trae-ide',
      prompt: 'Do not call submit_result',
      workspacePath: 'C:\\work\\my-workspace',
    });
    expect(first.status).toBe('partial');
    expect(first.callbackTimedOut).toBe(true);
    expect(first.nudgeSent).toBe(true);
    expect(first.errorDetail).toBe('CALLBACK_TIMEOUT');
    expect(first.scrapedReply).toContain(reply);
    expect(first.text).toContain('partial');
    expect(first.text).toContain(reply);
    expect(fakeCdp.state.insertedTexts).toHaveLength(2);
    expect(fakeCdp.state.insertedTexts[1]).toContain('task_id="task-timeout-1"');
    expect(fakeCdp.state.insertedTexts[1]).toContain('ag_trae_bridge.submit_result');
    let status = manager.getPublicStatus();
    expect(status.lastSubmission).toMatchObject({ taskId: 'task-timeout-1', status: 'partial', errorDetail: 'CALLBACK_TIMEOUT' });
    expect(status.timeoutStreak).toBe(1);
    expect(status.cooldown).toBeNull();
    expect(manager.isCoolingDown()).toBe(false);

    const second = await manager.runTask({
      taskId: 'task-timeout-2',
      providerId: 'trae_ide',
      modelId: 'trae-ide',
      prompt: 'Also forget callback',
      workspacePath: 'C:\\work\\my-workspace',
    });
    expect(second.status).toBe('partial');
    expect(fakeCdp.state.insertedTexts).toHaveLength(4);
    status = manager.getPublicStatus();
    expect(status.timeoutStreak).toBe(2);
    expect(status.cooldown).toBeTruthy();
    expect(status.cooldown?.reason).toBe('timeout_streak');
    expect(status.state).toBe('cooldown');
    expect(manager.isCoolingDown()).toBe(true);

    const cooldownErr = await manager
      .runTask({
        taskId: 'task-timeout-3',
        providerId: 'trae_ide',
        modelId: 'trae-ide',
        prompt: 'Should be rejected',
        workspacePath: 'C:\\work\\my-workspace',
      })
      .catch((e) => e);
    expect(cooldownErr).toBeInstanceOf(TraeWorkerError);
    expect(cooldownErr.code).toBe('COOLDOWN');
    expect(cooldownErr.status).toBe(429);
    expect(cooldownErr.retryAfterSec).toBeGreaterThan(0);
    expect(fakeCdp.state.insertedTexts).toHaveLength(4);

    const cleared = manager.clearCooldown();
    expect(cleared.cooldown).toBeNull();
    expect(cleared.timeoutStreak).toBe(0);
    expect(cleared.state).toBe('idle');
    expect(manager.isCoolingDown()).toBe(false);

    const recovered = manager.runTask({
      taskId: 'task-recovered',
      providerId: 'trae_ide',
      modelId: 'trae-ide',
      prompt: 'Recover with callback',
      workspacePath: 'C:\\work\\my-workspace',
    });
    await waitFor(() => fakeCdp.state.insertedTexts.length >= 5);
    const okCall = await mcpToolCall(manager.bridgeUrl(), token, 'submit_result', {
      task_id: 'task-recovered',
      status: 'success',
      summary: 'Recovered',
      changed_files: [],
      verification: '',
      error_detail: '',
    });
    expect(okCall.isError).toBe(false);
    const recoveredResult = await recovered;
    expect(recoveredResult.status).toBe('success');
    expect(manager.getPublicStatus()).toMatchObject({ state: 'idle', timeoutStreak: 0, cooldown: null });
  });

  it('detects quota / rate-limit keywords on the page and triggers cooldown', async () => {
    const { hubDir } = makeHubDirPort0();
    let pageText = '当前账号免费额度已用尽';
    const fakeCdp = createFakeCdp({
      sendFound: () => true,
      pageText: () => pageText,
      lastReply: () => pageText,
    });
    const fetchImpl = makeCdpFetch(() => makeTargets());
    const manager = makeManager(hubDir, fakeCdp, fetchImpl, {
      nudgeAfterMs: 500,
      secondTimeoutMs: 500,
      monitorIntervalMs: 5,
      cooldownSec: 60,
      quotaCooldownSec: 90,
    });
    cleanups.push(() => {
      void manager.stop();
    });
    await manager.start();
    manager.saveSelectors(VALID_SELECTORS);

    const quotaErr = await manager
      .runTask({
        taskId: 'task-quota',
        providerId: 'trae_ide',
        modelId: 'trae-ide',
        prompt: 'Quota test',
        workspacePath: 'C:\\work\\my-workspace',
      })
      .catch((e) => e);
    expect(quotaErr).toBeInstanceOf(TraeWorkerError);
    expect(quotaErr.code).toBe('QUOTA_EXHAUSTED');
    expect(quotaErr.status).toBe(429);
    expect(quotaErr.errorCategory).toBe('quota_exhausted');
    let status = manager.getPublicStatus();
    expect(status.state).toBe('cooldown');
    expect(status.cooldown?.reason).toBe('quota_exhausted');
    expect(status.cooldown?.retryAfterSec).toBe(90);

    manager.clearCooldown();
    pageText = 'Rate limit exceeded, too many requests';
    const rateErr = await manager
      .runTask({
        taskId: 'task-rate',
        providerId: 'trae_ide',
        modelId: 'trae-ide',
        prompt: 'Rate test',
        workspacePath: 'C:\\work\\my-workspace',
      })
      .catch((e) => e);
    expect(rateErr).toBeInstanceOf(TraeWorkerError);
    expect(rateErr.code).toBe('RATE_LIMITED');
    expect(rateErr.status).toBe(429);
    status = manager.getPublicStatus();
    expect(status.cooldown?.reason).toBe('rate_limit');
    expect(status.cooldown?.retryAfterSec).toBe(60);
  });

  it('turns failed/blocked submissions into errors and accepts partial submissions', async () => {
    const { hubDir, token } = makeHubDirPort0();
    const fakeCdp = createFakeCdp({ sendFound: () => true, pageText: () => 'ok' });
    const fetchImpl = makeCdpFetch(() => makeTargets());
    const manager = makeManager(hubDir, fakeCdp, fetchImpl, {
      nudgeAfterMs: 400,
      secondTimeoutMs: 400,
    });
    cleanups.push(() => {
      void manager.stop();
    });
    await manager.start();
    manager.saveSelectors(VALID_SELECTORS);

    const runBlocked = manager.runTask({
      taskId: 'task-blocked',
      providerId: 'trae_ide',
      modelId: 'trae-ide',
      prompt: 'Blocked work',
      workspacePath: 'C:\\work\\my-workspace',
    });
    await waitFor(() => fakeCdp.state.insertedTexts.find((t) => t.includes('task-blocked')));
    await mcpToolCall(manager.bridgeUrl(), token, 'submit_result', {
      task_id: 'task-blocked',
      status: 'blocked',
      summary: 'Needs approval',
      changed_files: [],
      verification: '',
      error_detail: 'permission denied',
    });
    const blockedErr = await runBlocked.catch((e) => e);
    expect(blockedErr).toBeInstanceOf(TraeWorkerError);
    expect(blockedErr.code).toBe('TASK_BLOCKED');
    expect(blockedErr.status).toBe(502);
    expect(blockedErr.details?.submission_status).toBe('blocked');
    expect(manager.getPublicStatus().lastSubmission?.status).toBe('blocked');
    expect(manager.getPublicStatus().lastError).toContain('Needs approval');

    const runFailed = manager.runTask({
      taskId: 'task-failed',
      providerId: 'trae_ide',
      modelId: 'trae-ide',
      prompt: 'Failing work',
      workspacePath: 'C:\\work\\my-workspace',
    });
    await waitFor(() => fakeCdp.state.insertedTexts.find((t) => t.includes('task-failed')));
    await mcpToolCall(manager.bridgeUrl(), token, 'submit_result', {
      task_id: 'task-failed',
      status: 'failed',
      summary: 'Compilation failed',
      changed_files: ['src/a.ts'],
      verification: 'tsc: fail',
      error_detail: 'TS2322',
    });
    const failedErr = await runFailed.catch((e) => e);
    expect(failedErr.code).toBe('TASK_FAILED');
    expect(failedErr.status).toBe(502);
    expect(manager.getPublicStatus().lastError).toContain('TS2322');

    const runPartial = manager.runTask({
      taskId: 'task-partial-ok',
      providerId: 'trae_ide',
      modelId: 'trae-ide',
      prompt: 'Partial deliverable',
      workspacePath: 'C:\\work\\my-workspace',
    });
    await waitFor(() => fakeCdp.state.insertedTexts.find((t) => t.includes('task-partial-ok')));
    await mcpToolCall(manager.bridgeUrl(), token, 'submit_result', {
      task_id: 'task-partial-ok',
      status: 'partial',
      summary: 'Partially done',
      changed_files: [],
      verification: '',
      error_detail: '',
    });
    const partialOk = await runPartial;
    expect(partialOk.status).toBe('partial');
    expect(partialOk.callbackTimedOut).toBe(false);
    expect(partialOk.text).toContain('TRAE IDE subagent partial');
    expect(partialOk.text).toContain('Summary: Partially done');
  });

  it('rejects workspace mismatch, abort signals, and stops cleanly', async () => {
    const { hubDir } = makeHubDirPort0();
    const mismatchCdp = createFakeCdp({
      info: () => ({ title: 'TRAE - other-repo', href: 'file:///C:/work/other-repo', pathname: '/C:/work/other-repo' }),
      sendFound: () => true,
    });
    const fetchImpl = makeCdpFetch(() => makeTargets());
    const mismatchManager = makeManager(hubDir, mismatchCdp, fetchImpl);
    cleanups.push(() => {
      void mismatchManager.stop();
    });
    await mismatchManager.start();
    mismatchManager.saveSelectors(VALID_SELECTORS);
    const mismatchErr = await mismatchManager
      .runTask({
        taskId: 'task-mismatch',
        providerId: 'trae_ide',
        modelId: 'trae-ide',
        prompt: 'Wrong workspace',
        workspacePath: 'C:\\work\\my-workspace',
      })
      .catch((e) => e);
    expect(mismatchErr).toBeInstanceOf(TraeWorkerError);
    expect(mismatchErr.code).toBe('WORKSPACE_MISMATCH');
    expect(mismatchErr.status).toBe(409);
    expect(mismatchCdp.state.insertedTexts).toHaveLength(0);
    expect(mismatchManager.getPublicStatus().lastError).toContain('workspace mismatch');

    const { hubDir: hubDir2 } = makeHubDirPort0();
    const fakeCdp = createFakeCdp({ sendFound: () => true, pageText: () => 'ok' });
    const manager = makeManager(hubDir2, fakeCdp, fetchImpl, {
      nudgeAfterMs: 500,
      secondTimeoutMs: 500,
    });
    await manager.start();
    manager.saveSelectors(VALID_SELECTORS);

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      manager.runTask({
        taskId: 'task-preabort',
        providerId: 'trae_ide',
        modelId: 'trae-ide',
        prompt: 'ignored',
        workspacePath: 'C:\\work\\my-workspace',
        signal: preAborted.signal,
      }),
    ).rejects.toMatchObject({ code: 'ABORTED', status: 499 });

    const controller = new AbortController();
    const abortedRun = manager.runTask({
      taskId: 'task-abort',
      providerId: 'trae_ide',
      modelId: 'trae-ide',
      prompt: 'Cancel me',
      workspacePath: 'C:\\work\\my-workspace',
      signal: controller.signal,
    });
    await waitFor(() => fakeCdp.state.insertedTexts.find((t) => t.includes('task-abort')));
    controller.abort();
    await expect(abortedRun).rejects.toMatchObject({ code: 'ABORTED' });

    const stoppedRun = manager.runTask({
      taskId: 'task-stopped',
      providerId: 'trae_ide',
      modelId: 'trae-ide',
      prompt: 'Stop while running',
      workspacePath: 'C:\\work\\my-workspace',
    });
    await waitFor(() => fakeCdp.state.insertedTexts.find((t) => t.includes('task-stopped')));
    await manager.stop();
    await expect(stoppedRun).rejects.toMatchObject({ code: 'ABORTED' });
    await expect(
      manager.runTask({
        taskId: 'task-after-stop',
        providerId: 'trae_ide',
        modelId: 'trae-ide',
        prompt: 'No more',
        workspacePath: 'C:\\work\\my-workspace',
      }),
    ).rejects.toMatchObject({ code: 'ABORTED' });
    expect(manager.getPublicStatus()).toMatchObject({ listening: false, state: 'stopped' });
  });

  it('reports bridge bind failure as error + BRIDGE_UNAVAILABLE and missing selectors as SELECTORS_INVALID', async () => {
    const blocker = http.createServer((_req, res) => {
      res.statusCode = 200;
      res.end('busy');
    });
    const occupiedPort = await new Promise<number>((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(0, '127.0.0.1', () => {
        const addr = blocker.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });
    try {
      const { hubDir } = makeHubDirPort0({ mcpPort: occupiedPort });
      const fakeCdp = createFakeCdp();
      const fetchImpl = makeCdpFetch(() => makeTargets());
      const manager = makeManager(hubDir, fakeCdp, fetchImpl);
      cleanups.push(() => {
        void manager.stop();
      });
      expect(await manager.start()).toBe(false);
      const status = manager.getPublicStatus();
      expect(status.listening).toBe(false);
      expect(status.state).toBe('error');
      expect(status.bridgeError).toMatch(/Failed to listen/);
      const err = await manager
        .runTask({
          taskId: 'task-no-bridge',
          providerId: 'trae_ide',
          modelId: 'trae-ide',
          prompt: 'No bridge',
          workspacePath: 'C:\\work\\my-workspace',
        })
        .catch((e) => e);
      expect(err.code).toBe('BRIDGE_UNAVAILABLE');
      expect(err.status).toBe(503);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }

    const { hubDir: hubDir2 } = makeHubDirPort0();
    const fakeCdp2 = createFakeCdp({ sendFound: () => true });
    const manager2 = makeManager(hubDir2, fakeCdp2, makeCdpFetch(() => makeTargets()));
    cleanups.push(() => {
      void manager2.stop();
    });
    await manager2.start();
    const selectorErr = await manager2
      .runTask({
        taskId: 'task-no-selectors',
        providerId: 'trae_ide',
        modelId: 'trae-ide',
        prompt: 'No selectors',
        workspacePath: 'C:\\work\\my-workspace',
      })
      .catch((e) => e);
    expect(selectorErr.code).toBe('SELECTORS_INVALID');
    expect(selectorErr.status).toBe(400);
    expect(fakeCdp2.state.insertedTexts).toHaveLength(0);
  });

  it('persists config updates, launches TRAE with loopback CDP flags, and imports selectors', async () => {
    const { hubDir } = makeHubDirPort0();
    const spawnCalls: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }> = [];
    const fakeSpawn = ((cmd: string, args: string[], opts: Record<string, unknown>) => {
      spawnCalls.push({ cmd, args, opts });
      return { pid: 4242, on() {}, unref() {} };
    }) as unknown as TraeWorkerManagerOptions['spawnImpl'];
    const fakeCdp = createFakeCdp({ sendFound: () => true });
    const manager = makeManager(hubDir, fakeCdp, makeCdpFetch(() => makeTargets()), {
      spawnImpl: fakeSpawn,
    });
    cleanups.push(() => {
      void manager.stop();
    });
    await manager.start();

    expect(() => manager.launchTrae()).toThrow(/executable path/);
    expect(spawnCalls).toHaveLength(0);
    expect(manager.getPublicStatus().lastLaunch?.error).toMatch(/executable path/);

    const altSelectors = path.join(hubDir, 'alt-selectors.json');
    const updated = await manager.updateConfig({
      exePath: 'C:\\Fake\\TRAE.exe',
      selectorsPath: altSelectors,
    });
    expect(updated.listening).toBe(true);
    expect(updated.exePath).toBe('C:\\Fake\\TRAE.exe');
    expect(updated.selectorsPath).toBe(altSelectors);
    expect(manager.getConfigPublic().exePath).toBe('C:\\Fake\\TRAE.exe');
    const persisted = JSON.parse(fs.readFileSync(traeWorkerConfigPath(hubDir), 'utf8'));
    expect(persisted.exePath).toBe('C:\\Fake\\TRAE.exe');
    expect(fs.existsSync(altSelectors)).toBe(true);
    expect(manager.getPublicStatus().selectors.loaded).toBe(true);
    expect(manager.getPublicStatus().selectors.counts.chatInput).toBe(0);

    await expect(manager.updateConfig({ cdpPort: 0 })).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
      status: 400,
    });

    const launch = manager.launchTrae();
    expect(launch.ok).toBe(true);
    expect(launch.pid).toBe(4242);
    expect(launch.args).toEqual([
      '--remote-debugging-port=9222',
      '--remote-debugging-address=127.0.0.1',
      '--remote-allow-origins=*',
      '--window-position=-32000,-32000',
      '--window-size=900,700',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-features=CalculateNativeWinOcclusion',
    ]);
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].cmd).toBe('C:\\Fake\\TRAE.exe');
    expect(spawnCalls[0].opts.detached).toBe(true);
    expect(spawnCalls[0].opts.stdio).toBe('ignore');
    expect(manager.getPublicStatus().lastLaunch).toMatchObject({
      pid: 4242,
      args: [
        '--remote-debugging-port=9222',
        '--remote-debugging-address=127.0.0.1',
        '--remote-allow-origins=*',
        '--window-position=-32000,-32000',
        '--window-size=900,700',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-features=CalculateNativeWinOcclusion',
      ],
    });

    await manager.updateConfig({
      lightweightMode: true,
      userDataDir: 'C:\\TRAE\\profile',
      extensionsDir: 'C:\\TRAE\\extensions',
    });
    expect(manager.getConfigPublic()).toMatchObject({
      lightweightMode: true,
      userDataDir: 'C:\\TRAE\\profile',
      extensionsDir: 'C:\\TRAE\\extensions',
    });
    const lightweightLaunch = manager.launchTrae();
    expect(lightweightLaunch.args).toEqual([
      '--remote-debugging-port=9222',
      '--remote-debugging-address=127.0.0.1',
      '--remote-allow-origins=*',
      '--disable-gpu',
      '--js-flags="--max-old-space-size=512"',
      '--window-position=-32000,-32000',
      '--window-size=900,700',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-features=CalculateNativeWinOcclusion',
      '--user-data-dir=C:\\TRAE\\profile',
      '--extensions-dir=C:\\TRAE\\extensions',
    ]);
    expect(spawnCalls).toHaveLength(2);

    const saved = manager.saveSelectors(VALID_SELECTORS);
    expect(saved.selectors.ok).toBe(true);
    expect(saved.selectors.counts.chatInput).toBe(1);
    expect(JSON.parse(fs.readFileSync(altSelectors, 'utf8')).actions.chatInput).toEqual(['.chat-input']);

    const { hubDir: hubDir2 } = makeHubDirPort0({ exePath: 'C:\\Missing\\TRAE.exe' });
    const failingManager = makeManager(
      hubDir2,
      createFakeCdp(),
      makeCdpFetch(() => makeTargets()),
      {
        spawnImpl: (() => {
          throw new Error('ENOENT');
        }) as unknown as TraeWorkerManagerOptions['spawnImpl'],
      },
    );
    const launchErr = (() => {
      try {
        failingManager.launchTrae();
        return null;
      } catch (error) {
        return error as TraeWorkerError;
      }
    })();
    expect(launchErr).toBeInstanceOf(TraeWorkerError);
    expect(launchErr?.code).toBe('LAUNCH_FAILED');
    expect(launchErr?.status).toBe(500);
    expect(failingManager.getPublicStatus().lastLaunch?.error).toContain('ENOENT');
  });
});

// ───────────────────────────── Hub Runtime Integration ─────────────────────────────

function hubRequest(
  rt: HubRuntime,
  method: 'GET' | 'POST',
  pathname: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    const reqHeaders: Record<string, string | number> = {
      ...(Object.prototype.hasOwnProperty.call(headers, 'Authorization')
        ? {}
        : { Authorization: `Bearer ${rt.token}` }),
      ...headers,
      ...(body !== undefined
        ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
        : {}),
    };
    const req = http.request(
      { host: '127.0.0.1', port: rt.port, path: pathname, method, headers: reqHeaders },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          text += chunk;
        });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : undefined });
          } catch {
            resolve({ status: res.statusCode ?? 0, body: text });
          }
        });
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(payload);
    req.end();
  });
}

describe('REQ-056 Hub config, HTTP routes and TaskManager IDE dispatch', () => {
  it('adds an ide provider through config with local_ledger quota and visible projection', () => {
    const hubDir = makeTempDir();
    const { provider } = addProviderToConfigFile(hubDir, {
      label: 'TRAE Local',
      kind: 'ide',
      ideType: 'trae',
    });
    expect(provider.driver).toBe('ide');
    expect(provider.quota_driver).toBe('local_ledger');
    expect(provider.ideType).toBe('trae');
    expect(provider.category).toBe('ide');
    expect(provider.userAdded).toBe(true);
    expect(provider.models[0].id).toBe('trae-ide');

    const loaded = loadHubConfigs(hubDir);
    const visible = getVisibleProviders(loaded.providers, { cliReady: true });
    const ide = visible.find((p) => p.id === provider.id);
    expect(ide).toBeTruthy();
    expect(ide).toMatchObject({
      id: provider.id,
      driver: 'ide',
      category: 'ide',
      ideType: 'trae',
      configured: true,
    });
    expect(ide?.models[0].id).toBe('trae-ide');
  });

  it('wires runtime state, TRAE worker HTTP actions, masking, and TaskManager dispatch', async () => {
    const dataDir = makeTempDir('agy-req056-rt-');
    const hubDir = path.join(dataDir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    const initialToken = generateTraeLocalToken();
    fs.writeFileSync(
      path.join(hubDir, 'trae-worker.json'),
      JSON.stringify({
        exePath: '',
        cdpPort: 9222,
        mcpPort: 0,
        localToken: initialToken,
        selectorsPath: path.join(hubDir, 'trae-selectors.json'),
      }),
      'utf8',
    );
    const ideProvider: ProviderConfig = {
      id: 'trae_ide',
      label: 'TRAE IDE',
      driver: 'ide',
      quota_driver: 'local_ledger',
      ideType: 'trae',
      category: 'ide',
      userAdded: true,
      models: [{ id: 'trae-ide', context_window: 32768 }],
    };
    fs.writeFileSync(
      path.join(hubDir, 'providers.json'),
      JSON.stringify({ version: 1, providers: [ideProvider] }, null, 2),
      'utf8',
    );
    const tiers: TiersConfigFile['tiers'] = {
      ide_chain: {
        label: 'IDE Chain',
        chain: ['trae_ide:trae-ide'],
        fallback_on: ['error', 'quota', 'quota_exhausted', '429', 'rate_limit', 'timeout'],
      },
    };
    fs.writeFileSync(
      path.join(hubDir, 'tiers.json'),
      JSON.stringify({ version: 1, tiers }, null, 2),
      'utf8',
    );

    let pageText = 'Working normally';
    const spawnCalls: Array<{ cmd: string; args: string[] }> = [];
    const fakeCdp = createFakeCdp({
      sendFound: () => true,
      stopVisible: () => false,
      pageText: () => pageText,
      lastReply: () => pageText,
    });
    const fetchImpl = makeCdpFetch(() => makeTargets());
    const fakeSpawn = ((cmd: string, args: string[]) => {
      spawnCalls.push({ cmd, args });
      return { pid: 4242, on() {}, unref() {} };
    }) as unknown as TraeWorkerManagerOptions['spawnImpl'];

    const rt = await createHubRuntime({
      dataDir,
      port: 0,
      host: '127.0.0.1',
      cliReady: true,
      watch: false,
      env: {} as NodeJS.ProcessEnv,
      loadCustomModels: () => [],
      autoPricingRefresh: false,
      traeWorker: {
        nudgeAfterMs: 35,
        secondTimeoutMs: 35,
        monitorIntervalMs: 5,
        requestTimeoutMs: 1200,
        cooldownSec: 60,
        quotaCooldownSec: 90,
        fetchImpl,
        webSocketImpl: fakeCdp.WebSocketImpl,
        spawnImpl: fakeSpawn,
      },
    });
    runtimes.push(rt);
    await waitFor(() => rt.traeWorker.getPublicStatus().listening);
    rt.traeWorker.saveSelectors(VALID_SELECTORS);

    const currentToken = () =>
      rt.traeWorker
        .getMcpConfigTemplate()
        .mcpServers.ag_trae_bridge.headers.Authorization.replace(/^Bearer /i, '');

    expect(currentToken()).toBe(initialToken);
    const snap = rt.getPublicSnapshot();
    expect(snap.traeWorker).toBeTruthy();
    expect(snap.traeWorker?.tokenMasked).toBe(maskTraeToken(initialToken));
    expect(JSON.stringify(snap)).not.toContain(initialToken);

    const stateRes = await hubRequest(rt, 'GET', '/_hub/state');
    expect(stateRes.status).toBe(200);
    expect(stateRes.body.traeWorker).toBeTruthy();
    expect(stateRes.body.traeWorker.tokenMasked).toBe(maskTraeToken(initialToken));
    expect(JSON.stringify(stateRes.body)).not.toContain(initialToken);

    const selfCheckRes = await hubRequest(rt, 'POST', '/_hub/trae-worker/self-check', {});
    expect(selfCheckRes.status).toBe(200);
    expect(selfCheckRes.body.ok).toBe(true);
    expect(selfCheckRes.body.result).toMatchObject({
      ok: true,
      cdp: { ok: true, targetTitle: 'TRAE - my-workspace' },
      mcp: { ok: true, tools: ['report_progress', 'submit_result'] },
      selectors: { ok: true },
    });

    const cfgRes = await hubRequest(rt, 'POST', '/_hub/trae-worker/config', {
      exePath: 'C:\\Fake\\TRAE.exe',
    });
    expect(cfgRes.status).toBe(200);
    expect(cfgRes.body.ok).toBe(true);
    expect(cfgRes.body.config.exePath).toBe('C:\\Fake\\TRAE.exe');
    expect(cfgRes.body.config.hasLocalToken).toBe(true);
    expect(cfgRes.body.config).not.toHaveProperty('localToken');
    expect(JSON.stringify(cfgRes.body)).not.toContain(initialToken);

    const launchRes = await hubRequest(rt, 'POST', '/_hub/trae-worker/launch', {});
    expect(launchRes.status).toBe(200);
    expect(launchRes.body.ok).toBe(true);
    expect(launchRes.body.pid).toBe(4242);
    expect(launchRes.body.args).toEqual([
      '--remote-debugging-port=9222',
      '--remote-debugging-address=127.0.0.1',
      '--remote-allow-origins=*',
      '--window-position=-32000,-32000',
      '--window-size=900,700',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-features=CalculateNativeWinOcclusion',
    ]);
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].cmd).toBe('C:\\Fake\\TRAE.exe');

    const rotateRes = await hubRequest(rt, 'POST', '/_hub/trae-worker/rotate-token', {});
    expect(rotateRes.status).toBe(200);
    expect(rotateRes.body.ok).toBe(true);
    const rotatedToken = currentToken();
    expect(rotatedToken).not.toBe(initialToken);
    expect(JSON.stringify(rotateRes.body)).not.toContain(rotatedToken);
    const oldPing = await mcpPost(rt.traeWorker.bridgeUrl(), initialToken, {
      jsonrpc: '2.0',
      id: 1,
      method: 'ping',
    });
    expect(oldPing.status).toBe(401);
    const newPing = await mcpPost(rt.traeWorker.bridgeUrl(), rotatedToken, {
      jsonrpc: '2.0',
      id: 2,
      method: 'ping',
    });
    expect(newPing.status).toBe(200);

    const mcpConfigRes = await hubRequest(rt, 'POST', '/_hub/trae-worker/mcp-config', {});
    expect(mcpConfigRes.status).toBe(200);
    expect(mcpConfigRes.body.ok).toBe(true);
    const parsedMcp = JSON.parse(mcpConfigRes.body.json);
    expect(parsedMcp.mcpServers.ag_trae_bridge.url).toBe(rt.traeWorker.bridgeUrl());
    expect(parsedMcp.mcpServers.ag_trae_bridge.headers.Authorization).toBe(`Bearer ${rotatedToken}`);
    expect(mcpConfigRes.body.mcpConfig).toEqual(parsedMcp);

    const statusRes = await hubRequest(rt, 'POST', '/_hub/trae-worker/status', {});
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.ok).toBe(true);
    expect(statusRes.body.status.tokenMasked).toBe(maskTraeToken(rotatedToken));
    expect(JSON.stringify(statusRes.body)).not.toContain(rotatedToken);

    const selRes = await hubRequest(rt, 'POST', '/_hub/trae-worker/selectors', {
      content: JSON.stringify(VALID_SELECTORS),
    });
    expect(selRes.status).toBe(200);
    expect(selRes.body.ok).toBe(true);
    expect(selRes.body.selectors.counts).toMatchObject({ chatInput: 1, sendButton: 1 });
    const badSel = await hubRequest(rt, 'POST', '/_hub/trae-worker/selectors', { content: '{bad' });
    expect(badSel.status).toBe(400);
    expect(JSON.stringify(badSel.body)).not.toContain(rotatedToken);

    const unknownAction = await hubRequest(rt, 'POST', '/_hub/trae-worker/does-not-exist', {});
    expect(unknownAction.status).toBe(404);
    expect(unknownAction.body.ok).toBe(false);

    // TaskManager dispatch -> CDP prompt -> MCP callbacks -> TaskResult (zero spend).
    const delegatePromise = rt.tasks.runDelegate({
      prompt: 'Implement parser fix',
      tier: 'ide_chain',
      cwd: 'C:\\work\\my-workspace',
      allowedPaths: ['src/a.ts'],
    });
    const promptText = await waitFor(() =>
      fakeCdp.state.insertedTexts.find((t) => t.includes('Implement parser fix')),
    );
    expect(promptText).toContain('[ANTIGRAVITY_SUBAGENT_TASK]');
    expect(promptText).toContain('workspace: C:\\work\\my-workspace');
    expect(promptText).toContain('scope_limit: src/a.ts');
    const active = await waitFor(() => rt.traeWorker.getPublicStatus().activeTask);
    const taskId = active.taskId;
    expect(promptText).toContain(`task_id: ${taskId}`);

    const progressRes = await mcpToolCall(rt.traeWorker.bridgeUrl(), rotatedToken, 'report_progress', {
      task_id: taskId,
      stage: 'editing',
      note: 'patching parser',
    });
    expect(progressRes.isError).toBe(false);
    const submitRes = await mcpToolCall(rt.traeWorker.bridgeUrl(), rotatedToken, 'submit_result', {
      task_id: taskId,
      status: 'success',
      summary: 'Implemented parser fix',
      changed_files: ['src/a.ts'],
      verification: 'vitest pass',
      error_detail: '',
    });
    expect(submitRes.isError).toBe(false);
    const taskResult = await delegatePromise;
    expect(taskResult.provider).toBe('trae_ide');
    expect(taskResult.model).toBe('trae-ide');
    expect(taskResult.spent).toBe('0');
    expect(taskResult.text).toContain('Implemented parser fix');
    const stateAfter = await hubRequest(rt, 'GET', '/_hub/state');
    expect(JSON.stringify(stateAfter.body)).not.toContain(rotatedToken);

    // Forgotten callback -> scraped partial result returned to TaskManager.
    pageText = 'final partial findings from TRAE';
    const partialResult = await rt.tasks.runDelegate({
      prompt: 'Partial fallback task',
      tier: 'ide_chain',
      cwd: 'C:\\work\\my-workspace',
    });
    expect(partialResult.provider).toBe('trae_ide');
    expect(partialResult.spent).toBe('0');
    expect(partialResult.text).toContain('partial');
    expect(partialResult.text).toContain('final partial findings from TRAE');

    // Quota keyword -> TaskManager error, worker + store cooldown, then clear via HTTP.
    pageText = '当前账号免费额度已用尽';
    const quotaErr = await rt.tasks
      .runDelegate({
        prompt: 'Quota hit task',
        tier: 'ide_chain',
        cwd: 'C:\\work\\my-workspace',
      })
      .catch((e) => e);
    expect(quotaErr).toBeTruthy();
    expect(quotaErr.code).toBe('QUOTA_EXHAUSTED');
    expect(rt.traeWorker.isCoolingDown()).toBe(true);
    expect(rt.getPublicSnapshot().state.cooldowns['trae_ide:trae-ide']).toBeTruthy();

    const clearRes = await hubRequest(rt, 'POST', '/_hub/trae-worker/clear-cooldown', {});
    expect(clearRes.status).toBe(200);
    expect(clearRes.body.ok).toBe(true);
    expect(rt.traeWorker.isCoolingDown()).toBe(false);
    expect(rt.getPublicSnapshot().state.cooldowns['trae_ide:trae-ide']).toBeFalsy();
  });
});

// ───────────────────────────── HUD + IPC Wiring ─────────────────────────────

function makeHudIdeProvider(over: Partial<VisibleProviderSummary> = {}): VisibleProviderSummary {
  return {
    id: 'trae_ide',
    label: 'TRAE IDE',
    driver: 'ide',
    quota_driver: 'local_ledger',
    configured: true,
    models: [{ id: 'trae-ide', context_window: 32768 }],
    thinkingKinds: 'none',
    category: 'ide',
    ideType: 'trae',
    baseUrl: '',
    hasApiKey: false,
    source: 'custom_config',
    deletable: true,
    userAdded: true,
    ...over,
  } as unknown as VisibleProviderSummary;
}

function makeTraeWorkerSnapshot(
  over: Partial<NonNullable<HubPublicSnapshot['traeWorker']>> = {},
): NonNullable<HubPublicSnapshot['traeWorker']> {
  return {
    state: 'idle',
    listening: true,
    singleFlight: true,
    bridgeUrl: 'http://127.0.0.1:18765/mcp',
    cdpUrl: 'http://127.0.0.1:9222',
    host: '127.0.0.1',
    exePath: '',
    cdpPort: 9222,
    mcpPort: 18765,
    selectorsPath: 'trae-selectors.json',
    lightweightMode: false,
    hasLocalToken: true,
    tokenMasked: 'abcd…wxyz',
    selectors: {
      path: 'trae-selectors.json',
      loaded: true,
      ok: true,
      error: null,
      targetTitleKeywords: ['TRAE'],
      counts: { newChat: 1, chatInput: 1, sendButton: 1, stopButton: 1, lastReply: 1 },
      reloadedAt: 1,
    },
    bridgeError: null,
    queueLength: 0,
    activeTask: null,
    cooldown: null,
    timeoutStreak: 0,
    lastError: null,
    lastSubmission: null,
    lastLaunch: null,
    lastSelfCheck: null,
    ...over,
  };
}

function baseHudSnapshot(
  providers: VisibleProviderSummary[] = [makeHudIdeProvider()],
  over: Partial<HubPublicSnapshot> = {},
): HubPublicSnapshot {
  return {
    version: 1,
    providers,
    activeSubagents: [],
    errorAgentCount: 0,
    state: {
      version: 1,
      updatedAt: new Date(0).toISOString(),
      routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
      deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: 100 },
      workbuddy: {
        enabled: false,
        selectedModel: 'workbuddy-default',
        allowAutoModelSwitch: true,
        autoSwitchScope: 'per_task',
        allowedAutoModels: [],
        maxTurns: 15,
        creditFuseLimit: 0,
        officialCredits: null,
        activeTaskSpentCredits: 0,
        expiringSoon: [],
        quotaSource: 'unconfigured',
        lastSyncAt: null,
      },
      providerSettings: {},
      providerPriority: { enabled: true, order: [] },
      disabledProviders: [],
      cooldowns: {},
      quotas: {},
      tasks: [],
      ui: { pinnedSlots: [] },
    } as unknown as HubPublicSnapshot['state'],
    tiers: {},
    cliReady: true,
    ...over,
  };
}

function baseCardDeps(
  snapshot: HubPublicSnapshot,
  over: Partial<ProviderCardDeps> = {},
): ProviderCardDeps {
  return {
    stats: null,
    snapshot,
    subagentConfig: null,
    now: 1700000000000,
    selectedProviderId: 'overview',
    ...over,
  };
}

function makeDomHub(ipcOverrides: Record<string, unknown> = {}, snapshot = baseHudSnapshot()) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  const win = dom.window as unknown as Window & typeof globalThis;
  if (!win.matchMedia) {
    win.matchMedia = (() => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof win.matchMedia;
  }
  Object.defineProperty(dom.window.document, 'hidden', { configurable: true, get: () => false });
  const clipboardWrite = vi.fn(async (_text: string) => undefined);
  try {
    Object.defineProperty(win.navigator, 'clipboard', {
      configurable: true,
      value: { writeText: clipboardWrite },
    });
  } catch {
    /* clipboard is optional */
  }
  const ipc = {
    invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
      if (ipcOverrides[channel] !== undefined) {
        return typeof ipcOverrides[channel] === 'function'
          ? (ipcOverrides[channel] as Function)(...args)
          : ipcOverrides[channel];
      }
      if (channel === 'deepseek:get-stats') return { success: false };
      if (channel === 'hub:get-state') return snapshot;
      return { success: true };
    }),
    on: vi.fn(),
    send: vi.fn(),
    removeListener: vi.fn(),
  };
  const hub = createFloatingHub({ ipc: ipc as never, document: dom.window.document, window: win });
  cleanups.push(() => {
    hub.destroy();
    dom.window.close();
  });
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 40; i++) await Promise.resolve();
  };
  return { dom, win, ipc, hub, flush, snapshot, clipboardWrite };
}

describe('REQ-056 HUD TRAE IDE worker panel, provider card, add form and floating actions', () => {
  it('renders TRAE worker card with config inputs, controls, active/cooldown/submission/self-check details and masked token', () => {
    const worker = makeTraeWorkerSnapshot({
      state: 'running',
      activeTask: {
        taskId: 'task-ui-1',
        providerId: 'trae_ide',
        modelId: 'trae-ide',
        startedAt: '2026-01-01T00:00:00.000Z',
        lastHeartbeatAt: '2026-01-01T00:00:05.000Z',
        stage: 'editing',
        note: 'applying patch',
      },
      cooldown: { until: '2026-01-01T00:10:00.000Z', reason: 'quota_exhausted', retryAfterSec: 90 },
      timeoutStreak: 2,
      lastError: 'quota hit',
      lastSubmission: {
        taskId: 'task-ui-1',
        status: 'success',
        summary: 'Done via TRAE',
        changedFiles: ['src/a.ts'],
        verification: 'pass',
        errorDetail: '',
        submittedAt: '2026-01-01T00:00:10.000Z',
      },
      lastLaunch: {
        pid: 4242,
        launchedAt: 1,
        args: ['--remote-debugging-port=9222', '--remote-debugging-address=127.0.0.1'],
      },
      lastSelfCheck: {
        ok: true,
        checkedAt: 1,
        cdp: { ok: true },
        mcp: { ok: true, tools: ['report_progress', 'submit_result'] },
        selectors: { ok: true, path: 'trae-selectors.json' },
      },
    });
    const snap = baseHudSnapshot([makeHudIdeProvider()], { traeWorker: worker });
    const html = renderOverviewPanel(
      baseCardDeps(snap, {
        traeWorkerBusy: false,
        traeWorkerStatusText: 'Ready',
      }),
    );
    expect(html).toContain('data-agy-hub-card="trae-worker"');
    expect(html).toContain('data-agy-trae-worker-state="running"');
    expect(html).toContain('data-agy-trae-lifecycle="true"');
    expect(html).toContain('Lifecycle: on_demand (idle TTL 180s)');
    expect(html).toContain('offscreen window: on');
    expect(html).toContain('slim profile: off');
    expect(html).toContain('TRAE IDE Worker (CDP + MCP Callback)');
    expect(html).toContain('abcd…wxyz');
    expect(html).toContain('Active task: task-ui-1');
    expect(html).toContain('via trae_ide/trae-ide');
    expect(html).toContain('stage editing');
    expect(html).toContain('applying patch');
    expect(html).toContain('Cooldown until 2026-01-01T00:10:00.000Z (quota_exhausted');
    expect(html).toContain('timeout streak 2');
    expect(html).toContain('Last submission: task-ui-1 · success');
    expect(html).toContain('Done via TRAE');
    expect(html).toContain('pid 4242');
    expect(html).toContain('--remote-debugging-port=9222 --remote-debugging-address=127.0.0.1');
    expect(html).toContain('Last self-check: PASS');
    expect(html).toContain('newChat 1, chatInput 1, sendButton 1, stopButton 1, lastReply 1');
    expect(html).toContain('data-agy-trae-worker-status="true">Ready<');
    for (const control of [
      'trae-worker-save',
      'trae-worker-launch',
      'trae-worker-copy-mcp',
      'trae-worker-self-check',
      'trae-worker-clear-cooldown',
      'trae-worker-rotate-token',
      'trae-worker-save-selectors',
    ]) {
      expect(html).toContain(`data-agy-hub-control="${control}"`);
    }
    for (const input of [
      'trae-exe-path',
      'trae-cdp-port',
      'trae-mcp-port',
      'trae-selectors-path',
      'trae-user-data-dir',
      'trae-extensions-dir',
      'trae-lightweight-mode',
      'trae-lifecycle-mode',
      'trae-idle-ttl-sec',
      'trae-offscreen-window',
      'trae-slim-profile',
      'trae-profile-seed-dir',
      'trae-selectors-json',
    ]) {
      expect(html).toContain(`data-agy-hub-input="${input}"`);
    }
    // No raw token is rendered in the card (masked only).
    expect(html).not.toMatch(/[0-9a-f]{48}/);

    // When snapshot has no traeWorker the card is omitted.
    const noWorkerHtml = renderOverviewPanel(baseCardDeps(baseHudSnapshot()));
    expect(noWorkerHtml).not.toContain('data-agy-hub-card="trae-worker"');
  });

  it('renders IDE provider card with CDP/MCP connection info and IDE option in add-provider form', () => {
    const snap = baseHudSnapshot([makeHudIdeProvider()], { traeWorker: makeTraeWorkerSnapshot() });
    const cardHtml = renderHubPanel(baseCardDeps(snap, { selectedProviderId: 'trae_ide' }));
    expect(cardHtml).toContain('data-agy-provider-kind="ide"');
    expect(cardHtml).toContain('data-agy-ide-type="trae"');
    expect(cardHtml).toContain('TRAE (CDP + MCP)');
    expect(cardHtml).toContain('MCP listening');
    expect(cardHtml).toContain('http://127.0.0.1:18765/mcp');
    expect(cardHtml).toContain('IDE providers are driven by desktop CDP + local MCP callback');
    expect(cardHtml).not.toContain('data-agy-hub-control="provider-fetch-models" data-agy-hub-value="trae_ide"');

    const addHtml = renderOverviewPanel(
      baseCardDeps(snap, { addProviderOpen: true, addProviderKind: 'ide' }),
    );
    expect(addHtml).toContain('data-agy-add-kind="ide"');
    expect(addHtml).toContain('<option value="ide" selected>IDE (MCP / CDP)</option>');
    expect(addHtml).toContain('IDE workers connect via local MCP + CDP');
    expect(addHtml).not.toContain('data-agy-hub-input="add-provider-base-url"');
    expect(addHtml).not.toContain('data-agy-hub-input="add-provider-api-key"');
  });

  it('wires floatingHub TRAE worker controls to hub:trae-worker-action with feedback', async () => {
    const snapshot = baseHudSnapshot([makeHudIdeProvider()], { traeWorker: makeTraeWorkerSnapshot() });
    const calls: Array<{ action: string; payload?: unknown }> = [];
    const mockMcpToken = generateTraeLocalToken();
    const mcpJson = JSON.stringify({
      mcpServers: {
        ag_trae_bridge: {
          url: 'http://127.0.0.1:18765/mcp',
          headers: { Authorization: `Bearer ${mockMcpToken}` },
        },
      },
    });
    const { dom, hub, ipc, flush, clipboardWrite } = makeDomHub(
      {
        'hub:trae-worker-action': (action: string, payload?: unknown) => {
          calls.push({ action, ...(payload !== undefined ? { payload } : {}) });
          if (action === 'self-check') {
            return {
              success: true,
              ok: true,
              result: {
                ok: true,
                checkedAt: 1,
                cdp: { ok: true },
                mcp: { ok: true },
                selectors: { ok: true },
              },
              status: snapshot.traeWorker,
            };
          }
          if (action === 'selectors') {
            return {
              success: true,
              ok: true,
              selectors: { counts: { newChat: 1, chatInput: 1, sendButton: 1, stopButton: 1, lastReply: 1 } },
              status: snapshot.traeWorker,
            };
          }
          if (action === 'launch') {
            return {
              success: true,
              ok: true,
              pid: 4242,
              args: ['--remote-debugging-port=9222', '--remote-debugging-address=127.0.0.1'],
              status: snapshot.traeWorker,
            };
          }
          if (action === 'mcp-config') {
            return { success: true, ok: true, json: mcpJson };
          }
          if (action === 'config') {
            return { success: true, ok: true, status: snapshot.traeWorker };
          }
          return { success: true, ok: true, status: snapshot.traeWorker };
        },
      },
      snapshot,
    );
    await flush();
    hub.badge!.click();
    await flush();
    const doc = dom.window.document;
    const keystone = doc.querySelector<HTMLElement>('button.agy-hub-keystone');
    if (keystone) {
      keystone.click();
      await flush();
    }
    expect(doc.querySelector('[data-agy-hub-card="trae-worker"]')).toBeTruthy();
    const statusText = () => doc.querySelector('[data-agy-trae-worker-status]')?.textContent || '';

    // Self Check
    doc.querySelector<HTMLElement>('[data-agy-hub-control="trae-worker-self-check"]')!.click();
    await flush();
    expect(calls.some((c) => c.action === 'self-check')).toBe(true);
    expect(statusText()).toContain('Self-check passed');

    // Save Selectors from imported JSON textarea
    const selJson = JSON.stringify(VALID_SELECTORS);
    doc.querySelector<HTMLTextAreaElement>('[data-agy-hub-input="trae-selectors-json"]')!.value = selJson;
    doc.querySelector<HTMLElement>('[data-agy-hub-control="trae-worker-save-selectors"]')!.click();
    await flush();
    const selCall = calls.find((c) => c.action === 'selectors');
    expect(selCall?.payload).toEqual({ content: selJson });
    expect(statusText()).toContain('Selectors saved and hot-reloaded');

    // Copy .trae/mcp.json
    doc.querySelector<HTMLElement>('[data-agy-hub-control="trae-worker-copy-mcp"]')!.click();
    await flush();
    expect(calls.some((c) => c.action === 'mcp-config')).toBe(true);
    expect(clipboardWrite).toHaveBeenCalledWith(mcpJson);
    expect(statusText()).toContain('Copied .trae/mcp.json');

    // Save Config reads panel inputs
    doc.querySelector<HTMLInputElement>('[data-agy-hub-input="trae-exe-path"]')!.value = 'C:\\Apps\\TRAE.exe';
    doc.querySelector<HTMLInputElement>('[data-agy-hub-input="trae-cdp-port"]')!.value = '9333';
    doc.querySelector<HTMLInputElement>('[data-agy-hub-input="trae-mcp-port"]')!.value = '18888';
    doc.querySelector<HTMLInputElement>('[data-agy-hub-input="trae-selectors-path"]')!.value = 'alt-selectors.json';
    doc.querySelector<HTMLInputElement>('[data-agy-hub-input="trae-user-data-dir"]')!.value = 'C:\\TRAE\\profile';
    doc.querySelector<HTMLInputElement>('[data-agy-hub-input="trae-extensions-dir"]')!.value = 'C:\\TRAE\\ext';
    doc.querySelector<HTMLInputElement>('[data-agy-hub-input="trae-lightweight-mode"]')!.checked = true;
    doc.querySelector<HTMLSelectElement>('[data-agy-hub-input="trae-lifecycle-mode"]')!.value = 'persistent';
    doc.querySelector<HTMLInputElement>('[data-agy-hub-input="trae-idle-ttl-sec"]')!.value = '45';
    doc.querySelector<HTMLInputElement>('[data-agy-hub-input="trae-offscreen-window"]')!.checked = false;
    doc.querySelector<HTMLInputElement>('[data-agy-hub-input="trae-slim-profile"]')!.checked = true;
    doc.querySelector<HTMLInputElement>('[data-agy-hub-input="trae-profile-seed-dir"]')!.value = 'seed-dir';
    doc.querySelector<HTMLElement>('[data-agy-hub-control="trae-worker-save"]')!.click();
    await flush();
    const saveCall = calls.find((c) => c.action === 'config');
    expect(saveCall?.payload).toMatchObject({
      exePath: 'C:\\Apps\\TRAE.exe',
      cdpPort: 9333,
      mcpPort: 18888,
      selectorsPath: 'alt-selectors.json',
      lightweightMode: true,
      lifecycleMode: 'persistent',
      idleTtlMs: 45000,
      offscreenWindow: false,
      slimProfile: true,
      profileSeedDir: 'seed-dir',
      userDataDir: 'C:\\TRAE\\profile',
      extensionsDir: 'C:\\TRAE\\ext',
    });
    expect(statusText()).toContain('TRAE worker config saved');

    // Launch TRAE
    doc.querySelector<HTMLElement>('[data-agy-hub-control="trae-worker-launch"]')!.click();
    await flush();
    expect(calls.some((c) => c.action === 'launch')).toBe(true);
    expect(statusText()).toContain('TRAE launch requested (pid 4242)');
    expect(statusText()).toContain('--remote-debugging-port=9222 --remote-debugging-address=127.0.0.1');

    // Rotate token & Clear cooldown
    doc.querySelector<HTMLElement>('[data-agy-hub-control="trae-worker-rotate-token"]')!.click();
    await flush();
    expect(calls.some((c) => c.action === 'rotate-token')).toBe(true);
    doc.querySelector<HTMLElement>('[data-agy-hub-control="trae-worker-clear-cooldown"]')!.click();
    await flush();
    expect(calls.some((c) => c.action === 'clear-cooldown')).toBe(true);

    // Ensure the raw mock token was never rendered in the panel DOM.
    expect(doc.body.textContent || '').not.toContain(mockMcpToken);
    const invokedChannels = ipc.invoke.mock.calls.map((c: unknown[]) => c[0]);
    expect(invokedChannels).toContain('hub:trae-worker-action');
  });

  it('submits an IDE provider from the floating add-provider form without base URL or API key', async () => {
    const snapshot = baseHudSnapshot([], { traeWorker: makeTraeWorkerSnapshot() });
    const { dom, hub, ipc, flush } = makeDomHub(
      {
        'hub:add-provider': (payload: unknown) => ({ success: true, payload, snapshot }),
      },
      snapshot,
    );
    await flush();
    hub.badge!.click();
    await flush();
    const doc = dom.window.document;
    const keystone = doc.querySelector<HTMLElement>('button.agy-hub-keystone');
    if (keystone) {
      keystone.click();
      await flush();
    }
    doc.querySelector<HTMLElement>('[data-agy-hub-control="toggle-add-provider"]')!.click();
    await flush();
    const kindSelect = doc.querySelector<HTMLSelectElement>('[data-agy-hub-control="add-provider-kind"]')!;
    kindSelect.value = 'ide';
    kindSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await flush();
    expect(doc.querySelector('[data-agy-add-kind="ide"]')).toBeTruthy();
    expect(doc.querySelector('[data-agy-hub-input="add-provider-base-url"]')).toBeNull();
    expect(doc.querySelector('[data-agy-hub-input="add-provider-api-key"]')).toBeNull();
    doc.querySelector<HTMLInputElement>('[data-agy-hub-input="add-provider-name"]')!.value = 'TRAE UI';
    doc.querySelector<HTMLElement>('[data-agy-hub-control="add-provider-submit"]')!.click();
    await flush();
    const addCall = ipc.invoke.mock.calls.find((c: unknown[]) => c[0] === 'hub:add-provider');
    expect(addCall).toBeTruthy();
    expect(addCall![1]).toMatchObject({ label: 'TRAE UI', kind: 'ide', ideType: 'trae' });
    expect(addCall![1]).not.toHaveProperty('baseUrl');
  });
});

describe('REQ-056 customIpc hub:trae-worker-action', () => {
  const rawToken = generateTraeLocalToken();
  const customIpcSource = fs.readFileSync(path.resolve('src', 'customIpc.ts'), 'utf8');
  const customIpcCompiled = ts.transpileModule(customIpcSource, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  }).outputText;

  function loadCustomIpc(hub: unknown) {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const deps: Record<string, unknown> = {
      electron: {
        app: { getPath: () => os.tmpdir(), getFileIcon: undefined },
        ipcMain: {
          handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
            handlers.set(channel, handler),
          on: () => undefined,
        },
        shell: { openExternal: vi.fn(async () => undefined) },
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
        getProviderLoginUrl: () => '',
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
      Buffer,
      console: { log: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined },
      URL,
      setTimeout,
      clearTimeout,
    });
    moduleObj.exports.registerCustomModelHandlers(() => hub);
    return async (channel: string, ...args: unknown[]) => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`No handler for ${channel}`);
      return handler({}, ...args);
    };
  }

  function makeMockWorker() {
    return {
      getPublicStatus: vi.fn(() => ({ state: 'idle', tokenMasked: 'abcd…wxyz', listening: true })),
      getConfigPublic: vi.fn(() => ({
        exePath: '',
        cdpPort: 9222,
        mcpPort: 18765,
        selectorsPath: 'trae-selectors.json',
        hasLocalToken: true,
        tokenMasked: 'abcd…wxyz',
      })),
      updateConfig: vi.fn(async (patch: unknown) => ({ state: 'idle', patch })),
      saveSelectors: vi.fn((_content: unknown) => ({
        status: { state: 'idle' },
        selectors: {
          ok: true,
          counts: { newChat: 1, chatInput: 1, sendButton: 1, stopButton: 1, lastReply: 1 },
        },
      })),
      rotateToken: vi.fn(() => ({ state: 'idle', tokenMasked: 'wxyz…abcd' })),
      clearCooldown: vi.fn(() => ({ state: 'idle', cooldown: null })),
      launchTrae: vi.fn(() => ({
        ok: true,
        pid: 4242,
        args: ['--remote-debugging-port=9222', '--remote-debugging-address=127.0.0.1'],
        command: 'TRAE.exe --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1',
      })),
      selfCheck: vi.fn(async () => ({
        ok: true,
        checkedAt: 1,
        cdp: { ok: true },
        mcp: { ok: true },
        selectors: { ok: true, path: 'trae-selectors.json' },
      })),
      getMcpConfigJson: vi.fn(() =>
        JSON.stringify({
          mcpServers: {
            ag_trae_bridge: {
              url: 'http://127.0.0.1:18765/mcp',
              headers: { Authorization: `Bearer ${rawToken}` },
            },
          },
        }),
      ),
      getMcpConfigTemplate: vi.fn(() => ({
        mcpServers: {
          ag_trae_bridge: {
            url: 'http://127.0.0.1:18765/mcp',
            headers: { Authorization: `Bearer ${rawToken}` },
          },
        },
      })),
    };
  }

  it('dispatches config/selectors/rotate/clear/launch/self-check/mcp-config and clears only ide cooldowns', async () => {
    const worker = makeMockWorker();
    const broadcastState = vi.fn();
    const clearCooldownsForProvider = vi.fn();
    const hub = {
      traeWorker: worker,
      broadcastState,
      store: {
        getVisibleProviders: () => [
          { id: 'trae_ide', driver: 'ide' },
          { id: 'api_x', driver: 'api_agent' },
        ],
        clearCooldownsForProvider,
      },
    };
    const invoke = loadCustomIpc(hub);

    const statusRes: any = await invoke('hub:trae-worker-action', 'status');
    expect(statusRes).toMatchObject({ success: true, ok: true });
    expect(statusRes.status.tokenMasked).toBe('abcd…wxyz');
    expect(JSON.stringify(statusRes)).not.toContain(rawToken);

    const cfgRes: any = await invoke('hub:trae-worker-action', 'config', {
      exePath: 'C:\\Apps\\TRAE.exe',
      cdpPort: '9333',
      mcpPort: 18888,
      selectorsPath: 'alt-selectors.json',
    });
    expect(cfgRes).toMatchObject({ success: true, ok: true });
    expect(worker.updateConfig).toHaveBeenCalledWith({
      exePath: 'C:\\Apps\\TRAE.exe',
      cdpPort: 9333,
      mcpPort: 18888,
      selectorsPath: 'alt-selectors.json',
    });
    expect(broadcastState).toHaveBeenCalledWith(true);

    const selContent = JSON.stringify(VALID_SELECTORS);
    const selRes: any = await invoke('hub:trae-worker-action', 'selectors', { content: selContent });
    expect(selRes).toMatchObject({ success: true, ok: true });
    expect(worker.saveSelectors).toHaveBeenCalledWith(selContent);
    expect(JSON.stringify(selRes)).not.toContain(rawToken);

    const rotRes: any = await invoke('hub:trae-worker-action', 'rotate-token');
    expect(rotRes).toMatchObject({ success: true, ok: true });
    expect(worker.rotateToken).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(rotRes)).not.toContain(rawToken);

    const clearRes: any = await invoke('hub:trae-worker-action', 'clear-cooldown');
    expect(clearRes).toMatchObject({ success: true, ok: true });
    expect(worker.clearCooldown).toHaveBeenCalledTimes(1);
    expect(clearCooldownsForProvider).toHaveBeenCalledTimes(1);
    expect(clearCooldownsForProvider).toHaveBeenCalledWith('trae_ide');

    const launchRes: any = await invoke('hub:trae-worker-action', 'launch');
    expect(launchRes).toMatchObject({
      success: true,
      ok: true,
      pid: 4242,
      args: ['--remote-debugging-port=9222', '--remote-debugging-address=127.0.0.1'],
    });
    expect(worker.launchTrae).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(launchRes)).not.toContain(rawToken);

    const checkRes: any = await invoke('hub:trae-worker-action', 'self-check');
    expect(checkRes).toMatchObject({ success: true, ok: true, result: { ok: true } });
    expect(worker.selfCheck).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(checkRes)).not.toContain(rawToken);

    const mcpRes: any = await invoke('hub:trae-worker-action', 'mcp-config');
    expect(mcpRes).toMatchObject({ success: true, ok: true });
    expect(mcpRes.json).toContain(rawToken);
    expect(mcpRes.mcpConfig.mcpServers.ag_trae_bridge.headers.Authorization).toBe(`Bearer ${rawToken}`);
    expect(mcpRes.mcpConfig.mcpServers.ag_trae_bridge.url).toBe('http://127.0.0.1:18765/mcp');

    const unknownRes: any = await invoke('hub:trae-worker-action', 'unknown-action');
    expect(unknownRes).toMatchObject({ success: false, ok: false });
    expect(String(unknownRes.error)).toContain('Unknown TRAE worker action');
  });

  it('reports unavailable when the runtime has no traeWorker', async () => {
    const invoke = loadCustomIpc({ store: { getVisibleProviders: () => [] } });
    const res: any = await invoke('hub:trae-worker-action', 'status');
    expect(res).toMatchObject({ success: false, ok: false });
    expect(String(res.error)).toContain('TRAE worker unavailable');
  });
});
