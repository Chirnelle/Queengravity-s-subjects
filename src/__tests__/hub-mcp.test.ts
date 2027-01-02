/** Contract v1 §4 & §6 — self-describing hub MCP gateway and JSONC installer. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { buildHubInstructions, buildHubTools, formatHubRoutingStatus } from '../../scripts/hub-mcp-schema.mjs';
import { createHubServer, parseHubOptions, readRuntime, startEventWatcher } from '../../scripts/hub-mcp-server.mjs';
import { configureHubMcp, parseHubMcpArgs } from '../../scripts/hub-mcp-install.mjs';

vi.setConfig({ testTimeout: 15000, hookTimeout: 15000 });

const script = fileURLToPath(new URL('../../scripts/hub-mcp-server.mjs', import.meta.url));
const directories: string[] = [];
const clients: Client[] = [];
const servers: http.Server[] = [];
const watchers: { close(): void }[] = [];

function directory() {
  const value = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hub-mcp-test-'));
  directories.push(value);
  return value;
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function snapshot(overrides: any = {}) {
  return {
    version: 1,
    state: {
      version: 1,
      routing: { allowAgentPickEngine: true, lockedTarget: 'free_first' },
      workbuddy: { enabled: true, selectedModel: 'wb-default', allowAutoModelSwitch: true, allowedAutoModels: ['wb-a', 'wb-b'] },
      ...overrides,
    },
    providers: [],
    tiers: {},
    cliReady: true,
  };
}

function writeRuntime(dataDirectory: string, overrides: any = {}, existing?: any) {
  const runtime = { version: 1, port: 1, pid: process.pid, instance: randomUUID(), token: randomBytes(32).toString('hex'), ...(existing || {}), ...overrides };
  fs.mkdirSync(path.join(dataDirectory, 'hub'), { recursive: true });
  fs.writeFileSync(path.join(dataDirectory, 'hub', 'runtime.json'), JSON.stringify(runtime));
  return runtime;
}

async function fixture(options: any = {}) {
  const dataDirectory = directory();
  const requests: { url?: string; authorization?: string; body: any }[] = [];
  const f: any = {
    dataDirectory, requests, state: snapshot(options.state), status: 200,
    raw: undefined as string | undefined, entered: deferred(), disconnected: deferred(),
    hold: false, result: { ok: true, taskId: 'task-1', text: 'Subagent answer.', metaLine: 'meta', provider: 'deepseek', model: 'm', spent: '0', tokens: {}, sessionId: 'sess-1' },
    events: [] as string[], dropEvents: false, emit: undefined as undefined | ((event: string) => void), eventResponse: undefined,
    expectedToken: undefined as string | undefined,
    rotateTokenAfterState: undefined as string | undefined,
    stop: undefined as undefined | (() => Promise<void>),
  };
  const runtime = writeRuntime(dataDirectory);
  const server = http.createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : undefined;
    const expectedToken = f.expectedToken || runtime.token;
    if (req.headers.authorization !== `Bearer ${expectedToken}`) {
      res.statusCode = 401;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: false, error: 'Token rotated', code: 'UNAUTHORIZED' }));
      return;
    }
    requests.push({ url: req.url, authorization: req.headers.authorization, sessionHeader: req.headers['x-agy-session-id'], clientHeader: req.headers['x-agy-hub-client'], body });
    expect(req.headers.authorization).toBe(`Bearer ${expectedToken}`);
    expect(req.headers.origin).toBeUndefined();
    if (req.url === '/_hub/events') {
      if (f.dropEvents) { res.statusCode = 503; res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write('event: ready\ndata: {"ok":true}\n\n');
      f.emit = (event: string) => res.write(`event: ${event}\ndata: {"reason":"test"}\n\n`);
      f.eventResponse = res;
      req.on('close', () => f.disconnected.resolve());
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/_hub/state') {
      res.end(JSON.stringify(f.state));
      if (f.rotateTokenAfterState) {
        const newToken = f.rotateTokenAfterState;
        f.rotateTokenAfterState = undefined;
        f.expectedToken = newToken;
        const nextRuntime = { ...f.runtime, token: newToken };
        f.runtime = nextRuntime;
        fs.writeFileSync(path.join(dataDirectory, 'hub', 'runtime.json'), JSON.stringify(nextRuntime));
      }
      return;
    }
    if (req.url === '/_hub/offload' || req.url === '/_hub/delegate' || req.url === '/_hub/abort') {
      f.entered.resolve();
      if (f.hold) { res.once('close', () => f.disconnected.resolve()); return; }
      res.statusCode = f.status;
      res.end(f.raw ?? JSON.stringify(f.result));
      return;
    }
    res.statusCode = 404; res.end('{}');
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  f.runtime = writeRuntime(dataDirectory, { port }, runtime);
  f.server = server;
  f.stop = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  return f;
}

async function connect(dataDirectory: string, extraArgs: string[] = [], env?: Record<string, string>) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [script, '--data-dir', dataDirectory, ...extraArgs], stderr: 'pipe', ...(env ? { env } : {}) });
  const transcript: string[] = [];
  const errors: Error[] = [];
  let stderr = '';
  transport.onmessage = (message) => transcript.push(JSON.stringify(message));
  transport.stderr?.on('data', (chunk) => { stderr += chunk.toString(); });
  const client = new Client({ name: 'hub-mcp-test', version: '1.0.0' });
  clients.push(client);
  client.onerror = (error) => errors.push(error);
  await client.connect(transport);
  return { client, transcript, errors, stderr: () => stderr };
}

afterEach(async () => {
  for (const watcher of watchers.splice(0)) watcher.close();
  for (const client of clients.splice(0)) await client.close();
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
  for (const root of directories.splice(0)) {
    expect(path.dirname(path.resolve(root))).toBe(path.resolve(os.tmpdir()));
    expect(path.basename(root)).toMatch(/^agy-hub-mcp-test-/);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('hub MCP schema', () => {
  it('advertises static routing fields on both entry tools for an offline snapshot', () => {
    const tools = buildHubTools(null);
    expect(tools.map((tool: any) => tool.name)).toEqual(['offload_fast_task', 'delegate_heavy_subagent', 'abort_subagent', 'get_task_status', 'offload_file_analysis', 'hub_inspect_health', 'hub_diagnose_failures', 'hub_propose_or_apply_tuning']);
    for (const tool of tools.slice(0, 2)) {
      expect(tool.inputSchema.properties.engine).toBeDefined();
      expect(tool.inputSchema.properties.tier).toBeDefined();
      expect(tool.inputSchema.properties.workbuddy_model).toBeDefined();
      expect(tool.inputSchema.properties.workbuddy_model.enum).toBeUndefined();
      expect(tool.inputSchema.properties.session_id).toBeDefined();
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(tool.description).not.toContain('[USER LOCKED]');
      expect(tool.description).not.toContain('[WORKBUDDY MODEL LOCKED]');
    }
  });

  it('keeps routing fields static when agent picking or model switching is locked', () => {
    const locked = snapshot({ routing: { allowAgentPickEngine: false, lockedTarget: 'workbuddy-intl' } });
    const lockedTools = buildHubTools(locked);
    for (const tool of lockedTools.slice(0, 2)) {
      expect(tool.inputSchema.properties.engine).toBeDefined();
      expect(tool.inputSchema.properties.tier).toBeDefined();
      expect(tool.inputSchema.properties.workbuddy_model).toBeDefined();
      expect(tool.inputSchema.properties.workbuddy_model.enum).toBeUndefined();
      expect(tool.description).not.toContain('[USER LOCKED]');
      expect(tool.description).not.toContain('[WORKBUDDY MODEL LOCKED]');
    }
    expect(lockedTools.slice(0, 2).map((t: any) => t.inputSchema.properties.workbuddy_model.enum)).toEqual([undefined, undefined]);
    expect(lockedTools[2].inputSchema.properties.workbuddy_model).toBeUndefined();
    expect(buildHubTools(snapshot({ workbuddy: { ...snapshot().state.workbuddy, allowAutoModelSwitch: false } }))[1].inputSchema.properties.workbuddy_model.enum).toBeUndefined();
    expect(buildHubInstructions(locked)).toBe(buildHubInstructions(null));
    expect(buildHubInstructions(locked)).not.toContain('workbuddy-intl');
    expect(buildHubInstructions(locked)).not.toContain('[USER LOCKED]');
    expect(buildHubInstructions(locked)).not.toContain('[WORKBUDDY MODEL LOCKED]');
  });

  it('formats live routing status for locked and Agent Auto snapshots', () => {
    const locked = snapshot({ routing: { allowAgentPickEngine: false, lockedTarget: 'workbuddy-intl' } });
    expect(formatHubRoutingStatus(locked)).toBe('[Hub Routing: Locked -> workbuddy-intl | Agent args ignored]');
    expect(formatHubRoutingStatus(locked, { provider: 'workbuddy-intl', model: 'wb-pro' })).toBe(
      '[Hub Routing: Locked -> workbuddy-intl/wb-pro | Agent args ignored]',
    );
    expect(formatHubRoutingStatus(locked, { provider: 'deepseek', model: 'ds-r1' })).toBe(
      '[Hub Routing: Locked -> workbuddy-intl -> deepseek/ds-r1 | Agent args ignored]',
    );
    const lockedModel = snapshot({
      routing: { allowAgentPickEngine: false, lockedTarget: 'workbuddy-intl' },
      workbuddy: { ...snapshot().state.workbuddy, allowAutoModelSwitch: false },
    });
    expect(formatHubRoutingStatus(lockedModel, { provider: 'workbuddy-intl', model: 'wb-pro' })).toBe(
      '[Hub Routing: Locked -> workbuddy-intl/wb-pro | Agent args ignored | WorkBuddy model locked]',
    );
    expect(formatHubRoutingStatus(snapshot(), { provider: 'deepseek', model: 'm' })).toBe(
      '[Hub Routing: Agent Auto (free_first) -> deepseek/m]',
    );
  });

  it('returns a fresh, unshared schema on every call', () => {
    const first = buildHubTools(snapshot());
    first[1].inputSchema.properties.prompt.description = 'mutated';
    expect(buildHubTools(snapshot())[1].inputSchema.properties.prompt.description).not.toBe('mutated');
  });

  it('builds instructions that mention session refinement and cwd safety', () => {
    const text = buildHubInstructions(null);
    expect(text).toContain('session_id');
    expect(text).toContain('same cwd');
    expect(text).toContain('abort_subagent');
    expect(text).toContain('permission_mode');
    expect(text).toContain('DEMIURGE MANDATORY TOOL USE');
    expect(text).toContain('NEVER self-solve');
    expect(text).toContain('offload_fast_task');
  });

  it('advertises Demiurge mandatory tool use on entry tools', () => {
    const tools = buildHubTools(null);
    expect(tools[0].description).toMatch(/demiurge mode tool use is mandatory/i);
    expect(tools[1].description).toMatch(/demiurge mode tool use is mandatory/i);
  });

  it('advertises permission_mode enum on offload/delegate but not abort', () => {
    const tools = buildHubTools(null);
    const expected = ['acceptEdits', 'bypassPermissions', 'default', 'plan', 'dontAsk', 'auto'];
    expect(tools[0].inputSchema.properties.permission_mode.enum).toEqual(expected);
    expect(tools[1].inputSchema.properties.permission_mode.enum).toEqual(expected);
    expect(tools[2].inputSchema.properties.permission_mode).toBeUndefined();
  });
});

describe('hub runtime discovery', () => {
  it('parses --data-dir and defaults to the antigravity home', () => {
    expect(parseHubOptions(['--data-dir', path.join(os.tmpdir(), 'x')]).dataDirectory).toBe(path.resolve(os.tmpdir(), 'x'));
    expect(parseHubOptions([]).dataDirectory).toBe(path.join(os.homedir(), '.gemini', 'antigravity'));
    expect(parseHubOptions(['--session-id', 'conv-9']).sessionId).toBe('conv-9');
    expect(() => parseHubOptions(['--data-dir'])).toThrow('Usage');
    expect(() => parseHubOptions(['--other', 'x'])).toThrow('Usage');
    expect(() => parseHubOptions(['--session-id', '__proto__'])).toThrow('Usage');
  });

  it('rejects an oversized, malformed or linked runtime file', () => {
    const dataDirectory = directory();
    writeRuntime(dataDirectory);
    expect(readRuntime(dataDirectory).version).toBe(1);
    fs.writeFileSync(path.join(dataDirectory, 'hub', 'runtime.json'), ' '.repeat(8193));
    expect(() => readRuntime(dataDirectory)).toThrow('Invalid hub runtime state');
    fs.writeFileSync(path.join(dataDirectory, 'hub', 'runtime.json'), JSON.stringify({ version: 1, port: 1, pid: -1, instance: randomUUID(), token: 'bad' }));
    expect(() => readRuntime(dataDirectory)).toThrow('Invalid hub runtime state');
    const linked = directory();
    fs.symlinkSync(path.join(dataDirectory, 'hub'), path.join(linked, 'hub'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => readRuntime(linked)).toThrow('Linked hub runtime state');
    const realRoot = directory();
    writeRuntime(realRoot);
    const linkedRoot = path.join(directory(), 'antigravity-link');
    fs.symlinkSync(realRoot, linkedRoot, process.platform === 'win32' ? 'junction' : 'dir');
    expect(readRuntime(linkedRoot).version).toBe(1);
  });

  it('reports a missing runtime file as a not-running hub', () => {
    expect(() => readRuntime(directory())).toThrow('not running');
  });
});

describe('hub MCP gateway protocol', () => {
  it('lists static tools from /_hub/state and reports the lock in live routing lines', async () => {
    const f = await fixture({ state: { routing: { allowAgentPickEngine: false, lockedTarget: 'workbuddy_cli' } } });
    const { client, transcript, errors, stderr } = await connect(f.dataDirectory);
    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toEqual(['offload_fast_task', 'delegate_heavy_subagent', 'abort_subagent', 'get_task_status', 'offload_file_analysis', 'hub_inspect_health', 'hub_diagnose_failures', 'hub_propose_or_apply_tuning', 'request_agy_official_advisory', 'settle_agy_official_advisory']);
    const delegate = tools.tools[1];
    expect((delegate.inputSchema as any).properties.engine).toBeDefined();
    expect((delegate.inputSchema as any).properties.tier).toBeDefined();
    expect((delegate.inputSchema as any).properties.workbuddy_model).toBeDefined();
    expect((delegate.inputSchema as any).properties.workbuddy_model.enum).toBeUndefined();
    expect(delegate.description).not.toContain('[USER LOCKED]');
    expect((tools as any).instructions || '').not.toContain('workbuddy_cli');
    expect(transcript.join('\n')).not.toContain(f.runtime.token);
    expect(stderr()).toBe('');
    expect(errors).toEqual([]);
  });

  it('falls back to the static schema when the hub is offline', async () => {
    const dataDirectory = directory();
    const { client } = await connect(dataDirectory);
    const tools = await client.listTools();
    expect(tools.tools).toHaveLength(10);
    expect((tools.tools[1].inputSchema as any).properties.engine).toBeDefined();
    expect((tools.tools[1].inputSchema as any).properties.workbuddy_model).toBeDefined();
  });

  it('proxies an offload call and returns the hub text, meta footer and routing status', async () => {
    const f = await fixture();
    const { client } = await connect(f.dataDirectory);
    const result: any = await client.callTool({ name: 'offload_fast_task', arguments: { prompt: 'Summarise this.', tier: 'free_first' } });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('Subagent answer.');
    expect(result.content[0].text).toContain('meta');
    expect(result.content[0].text).toContain('[Hub Routing: Agent Auto (free_first) -> deepseek/m]');
    const call = f.requests.find((request: any) => request.url === '/_hub/offload');
    expect(call?.body).toEqual({ prompt: 'Summarise this.', tier: 'free_first' });
  });

  it('auto-carries a configured host session id via header without mutating subagent session_id', async () => {
    const f = await fixture();
    const { client } = await connect(f.dataDirectory, ['--session-id', 'conv-auto-1']);
    const result: any = await client.callTool({ name: 'offload_fast_task', arguments: { prompt: 'Scoped.' } });
    expect(result.isError).toBeUndefined();
    const stateRequest = f.requests.find((request: any) => request.url === '/_hub/state');
    expect(stateRequest?.sessionHeader).toBe('conv-auto-1');
    const call = f.requests.find((request: any) => request.url === '/_hub/offload');
    expect(call?.sessionHeader).toBe('conv-auto-1');
    expect(call?.body).toEqual({ prompt: 'Scoped.' });
  });

  it('sends X-AGY-Hub-Client and reconnects once after a 401 token rotation without losing the call', async () => {
    const f = await fixture();
    const { client } = await connect(f.dataDirectory);
    const first: any = await client.callTool({
      name: 'offload_fast_task',
      arguments: { prompt: 'before rotation' },
    });
    expect(first.isError).toBeUndefined();
    const firstCall = f.requests.find((request: any) => request.url === '/_hub/offload');
    expect(firstCall?.clientHeader).toBe('hub-mcp-server/1');

    const oldToken = f.runtime.token;
    const newToken = randomBytes(32).toString('hex');
    f.rotateTokenAfterState = newToken;
    const second: any = await client.callTool({
      name: 'offload_fast_task',
      arguments: { prompt: 'after rotation' },
    });
    expect(second.isError).toBeUndefined();
    expect(second.content[0].text).toContain('Subagent answer.');
    const offloadCalls = f.requests.filter((request: any) => request.url === '/_hub/offload');
    expect(offloadCalls).toHaveLength(2);
    expect(offloadCalls[0].authorization).toBe(`Bearer ${oldToken}`);
    expect(offloadCalls[1].authorization).toBe(`Bearer ${newToken}`);
    expect(offloadCalls[1].clientHeader).toBe('hub-mcp-server/1');
  });

  it('returns HUB_MCP_OFFLINE with suggestedAction solo_fallback when reconnect fails', async () => {
    const f = await fixture();
    const serverEnv = Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    );
    const { client } = await connect(f.dataDirectory, [], { ...serverEnv, AGY_HUB_AUTO_START: '0' });
    const first: any = await client.callTool({
      name: 'offload_fast_task',
      arguments: { prompt: 'before shutdown' },
    });
    expect(first.isError).toBeUndefined();
    await f.stop();
    const index = servers.indexOf(f.server);
    if (index >= 0) servers.splice(index, 1);

    const offline: any = await client.callTool({
      name: 'offload_fast_task',
      arguments: { prompt: 'hub is down' },
    });
    expect(offline.isError).toBe(true);
    const payload = JSON.parse(offline.content[0].text);
    expect(payload).toMatchObject({
      ok: false,
      code: 'HUB_MCP_OFFLINE',
      suggestedAction: 'solo_fallback',
      retryable: true,
    });
  });

  it('proxies a delegate call and an abort call', async () => {
    const f = await fixture();
    const { client } = await connect(f.dataDirectory);
    await client.callTool({ name: 'delegate_heavy_subagent', arguments: { prompt: 'Deep review.', session_id: 'sess-1', workbuddy_model: 'wb-a' } });
    expect(f.requests.find((request: any) => request.url === '/_hub/delegate')?.body).toMatchObject({ session_id: 'sess-1', workbuddy_model: 'wb-a' });
    f.result = { ok: true, taskId: 'task-1', status: 'aborted' };
    const aborted: any = await client.callTool({ name: 'abort_subagent', arguments: { task_id: 'task-1' } });
    expect(JSON.stringify(aborted)).toContain('aborted');
    expect(aborted.content[0].text).toContain('[Hub Routing: Agent Auto (free_first)]');
    expect(f.requests.find((request: any) => request.url === '/_hub/abort')?.body).toEqual({ task_id: 'task-1' });
  });

  it('passes routing arguments through while locked and reports the effective locked destination', async () => {
    const f = await fixture({
      state: { routing: { allowAgentPickEngine: false, lockedTarget: 'workbuddy-intl' } },
    });
    f.result = {
      ok: true,
      taskId: 'task-locked',
      text: 'Locked answer.',
      metaLine: 'meta',
      provider: 'workbuddy-intl',
      model: 'wb-pro',
      spent: '1 credits',
      tokens: {},
      sessionId: 'sess-2',
    };
    const { client } = await connect(f.dataDirectory);
    const result: any = await client.callTool({
      name: 'delegate_heavy_subagent',
      arguments: { prompt: 'Deep review.', engine: 'deepseek', tier: 'free_first', workbuddy_model: 'wb-pro' },
    });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('Locked answer.');
    expect(result.content[0].text.trimEnd().endsWith('[Hub Routing: Locked -> workbuddy-intl/wb-pro | Agent args ignored]')).toBe(true);
    expect(f.requests.find((request: any) => request.url === '/_hub/delegate')?.body).toMatchObject({
      engine: 'deepseek',
      tier: 'free_first',
      workbuddy_model: 'wb-pro',
    });
  });

  it('forwards a valid permission_mode and rejects invalid values', async () => {
    const f = await fixture();
    const { client } = await connect(f.dataDirectory);
    const ok: any = await client.callTool({ name: 'delegate_heavy_subagent', arguments: { prompt: 'Run shell.', permission_mode: 'bypassPermissions' } });
    expect(ok.isError).toBeUndefined();
    expect(f.requests.find((request: any) => request.url === '/_hub/delegate')?.body).toMatchObject({ permission_mode: 'bypassPermissions' });
    const okOffload: any = await client.callTool({ name: 'offload_fast_task', arguments: { prompt: 'Run shell.', permission_mode: 'dontAsk' } });
    expect(okOffload.isError).toBeUndefined();
    expect(f.requests.find((request: any) => request.url === '/_hub/offload')?.body).toMatchObject({ permission_mode: 'dontAsk' });
    const bad: any = await client.callTool({ name: 'offload_fast_task', arguments: { prompt: 'x', permission_mode: 'root' } });
    expect(bad.isError).toBe(true);
    expect(f.requests.filter((request: any) => request.url === '/_hub/offload')).toHaveLength(1);
  });

  it.each([
    { prompt: '' },
    { prompt: 'x', apiKey: 'nope' },
    { prompt: 'x', apiUrl: 'https://example.invalid' },
    { prompt: 'x', files: [1] },
    { prompt: 'x', tier: 5 },
    { prompt: '\u{1F600}'.repeat(16384), context: 'x' },
  ])('rejects invalid arguments before contacting the hub (%#)', async (args) => {
    const f = await fixture();
    const { client } = await connect(f.dataDirectory);
    const result: any = await client.callTool({ name: 'offload_fast_task', arguments: args as any });
    expect(result.isError).toBe(true);
    expect(f.requests.filter((request: any) => request.url === '/_hub/offload')).toEqual([]);
  });

  it('rejects an unknown tool and a failed hub response without leaking bodies', async () => {
    const f = await fixture();
    const { client, transcript } = await connect(f.dataDirectory);
    const unknown: any = await client.callTool({ name: 'not_a_tool', arguments: {} });
    expect(unknown.isError).toBe(true);
    f.status = 500;
    f.raw = JSON.stringify({ error: `private ${f.runtime.token}` });
    const failed: any = await client.callTool({ name: 'offload_fast_task', arguments: { prompt: 'x' } });
    expect(failed.isError).toBe(true);
    expect(JSON.stringify(failed)).not.toContain(f.runtime.token);
    expect(transcript.join('\n')).not.toContain(f.runtime.token);
  });

  it('surfaces structured non-200 hub errors and redacts secrets', async () => {
    const f = await fixture();
    const { client, transcript } = await connect(f.dataDirectory);
    f.status = 422;
    f.raw = JSON.stringify({
      ok: false,
      error: `No eligible provider (${f.runtime.token})`,
      code: 'MAX_TURNS_EXCEEDED',
      tried_candidates: ['workbuddy-cn:wb-a'],
      available_providers: ['workbuddy-intl', 'deepseek'],
      details: { failure_kind: 'max_turns', authorization: 'Bearer supersecret', nested_secret: f.runtime.token },
      token: f.runtime.token,
    });
    const result: any = await client.callTool({ name: 'delegate_heavy_subagent', arguments: { prompt: 'x' } });
    expect(result.isError).toBe(true);
    const text = result.content[0].text;
    expect(text).not.toContain(f.runtime.token);
    expect(text).not.toContain('supersecret');
    expect(transcript.join('\n')).not.toContain(f.runtime.token);
    const parsed = JSON.parse(text);
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe('MAX_TURNS_EXCEEDED');
    expect(parsed.http_status).toBe(422);
    expect(parsed.status).toBe(422);
    expect(parsed.error).toContain('Hub request failed (HTTP 422)');
    expect(parsed.tried_candidates).toEqual(['workbuddy-cn:wb-a']);
    expect(parsed.available_providers).toEqual(['workbuddy-intl', 'deepseek']);
    expect(parsed.failure_kind).toBe('max_turns');
    expect(parsed.routing_status).toContain('[Hub Routing: Agent Auto (free_first)]');
  });

  it('cancels an in-flight tool call when the client aborts', async () => {
    const f = await fixture();
    f.hold = true;
    const { client } = await connect(f.dataDirectory);
    const controller = new AbortController();
    const pending = client
      .callTool({ name: 'offload_fast_task', arguments: { prompt: 'hold' } }, undefined, { signal: controller.signal })
      .then(() => 'resolved', (error: any) => error);
    await f.entered.promise;
    controller.abort();
    await pending;
    await f.disconnected.promise;
    expect(f.requests.some((request: any) => request.url === '/_hub/offload')).toBe(true);
  });

  it('debounces schema_dirty into sendToolListChanged and reconnects with backoff', async () => {
    const f = await fixture();
    const calls: number[] = [];
    const server = createHubServer({ dataDirectory: f.dataDirectory });
    const fake = { sendToolListChanged: () => { calls.push(Date.now()); } };
    const watcher = startEventWatcher(fake as any, { dataDirectory: f.dataDirectory });
    watchers.push(watcher);
    await vi.waitFor(() => expect(f.eventResponse).toBeDefined());
    f.emit('schema_dirty');
    f.emit('schema_dirty');
    f.emit('schema_dirty');
    await vi.waitFor(() => expect(calls.length).toBe(1));
    f.emit('schema_dirty');
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(calls.length).toBe(2);
    expect(server).toBeDefined();
    watcher.close();
  });

  it('keeps retrying when the event stream is unavailable', async () => {
    const f = await fixture();
    f.dropEvents = true;
    const watcher = startEventWatcher({ sendToolListChanged: () => undefined } as any, { dataDirectory: f.dataDirectory });
    watchers.push(watcher);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(f.requests.some((request: any) => request.url === '/_hub/events')).toBe(true);
  });

  it('exposes an optional packet property and anyOf prompt/packet on both entry tools', () => {
    const tools = buildHubTools(null);
    for (const tool of tools.slice(0, 2)) {
      expect(tool.inputSchema.properties.packet).toEqual({
        type: 'object',
        description: expect.stringContaining('REQ-015 Contract v1 TaskPacket'),
      });
      expect(tool.inputSchema.anyOf).toEqual([{ required: ['prompt'] }, { required: ['packet'] }]);
      expect(tool.inputSchema.required).toBeUndefined();
      expect(tool.inputSchema.additionalProperties).toBe(false);
    }
    expect(tools[2].inputSchema.properties.packet).toBeUndefined();
  });

  it('forwards a packet-only call to /_hub/delegate without a prompt', async () => {
    const f = await fixture();
    const { client } = await connect(f.dataDirectory);
    const packet = { reqId: 'req-015', tool: 'delegate_heavy_subagent', writeDomain: '/tmp/wd', objective: 'do work' };
    const result: any = await client.callTool({ name: 'delegate_heavy_subagent', arguments: { packet } });
    expect(result.isError).toBeUndefined();
    const call = f.requests.find((request: any) => request.url === '/_hub/delegate');
    expect(call?.body).toEqual({ packet });
  });

  it('rejects a non-object packet before contacting the hub', async () => {
    const f = await fixture();
    const { client } = await connect(f.dataDirectory);
    const result: any = await client.callTool({ name: 'delegate_heavy_subagent', arguments: { packet: 'not-an-object' } });
    expect(result.isError).toBe(true);
    expect(f.requests.filter((request: any) => request.url === '/_hub/delegate')).toEqual([]);
  });

  it('appends SubagentReport and Hub Contract blocks when the response carries them', async () => {
    const f = await fixture();
    const report = { packetId: 'p-1', taskId: 'task-1', sessionId: 'sess-1', tokens: 12, contractVersion: 'v1' };
    const contract = { accepted: true, version: 'v1' };
    f.result = {
      ok: true, taskId: 'task-1', text: 'Subagent answer.', metaLine: 'meta', provider: 'deepseek', model: 'm',
      tokens: {}, sessionId: 'sess-1', report, contract,
    };
    const { client } = await connect(f.dataDirectory);
    const result: any = await client.callTool({ name: 'delegate_heavy_subagent', arguments: { prompt: 'x' } });
    expect(result.isError).toBeUndefined();
    const text = result.content[0].text;
    expect(text).toContain(`[SubagentReport] ${JSON.stringify(report)}`);
    expect(text).toContain(`[Hub Contract] ${JSON.stringify(contract)}`);
    expect(text.trimEnd().endsWith('[Hub Routing: Agent Auto (free_first) -> deepseek/m]')).toBe(true);
  });

  it('blocks parallel delegate_heavy_subagent calls writing the same cwd at runtime', async () => {
    const f = await fixture();
    f.hold = true;
    const { client } = await connect(f.dataDirectory);
    const sameCwd = path.join(os.tmpdir(), 'shared-write-cwd');
    const ac = new AbortController();

    const firstPromise = client
      .callTool(
        { name: 'delegate_heavy_subagent', arguments: { prompt: 'First write task.', cwd: sameCwd } },
        undefined,
        { signal: ac.signal },
      )
      .catch(() => null);
    await f.entered.promise;

    const second: any = await client.callTool({
      name: 'delegate_heavy_subagent',
      arguments: { prompt: 'Conflicting write task.', cwd: sameCwd },
    });
    expect(second.isError).toBe(true);
    expect(second.content[0].text).toContain('PARALLEL_SAME_CWD_FORBIDDEN');

    ac.abort();
    await firstPromise;
  });

  it('blocks recursive dispatch when AGY_SOLO=1 or AGY_DELEGATION_DEPTH>=1', async () => {
    const f = await fixture();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [script, '--data-dir', f.dataDirectory],
      env: { ...process.env, AGY_SOLO: '1' } as Record<string, string>,
      stderr: 'pipe',
    });
    const client = new Client({ name: 'test-solo', version: '1.0.0' });
    clients.push(client);
    await client.connect(transport);
    const res: any = await client.callTool({
      name: 'delegate_heavy_subagent',
      arguments: { prompt: 'Should be blocked in solo mode.' },
    });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('SOLO_MODE_ACTIVE');
  });
});

describe('hub MCP installer', () => {
  function installerFixture(source: string | null = '{}\n') {
    const root = directory();
    const config = path.join(root, 'workspace with spaces', '.gemini', 'config', 'mcp_config.json');
    const dataDir = path.join(root, 'data with spaces');
    fs.mkdirSync(path.dirname(config), { recursive: true });
    if (source !== null) fs.writeFileSync(config, source);
    return { root, config, dataDir, state: `${config}.antigravity-subagent-hub/state.json`, backup: `${config}.antigravity-subagent-hub/original.jsonc` };
  }
  const read = (config: string) => fs.readFileSync(config, 'utf8');

  it('installs the gateway while preserving comments and other servers byte for byte', () => {
    const source = '\ufeff{\r\n  // Existing tools\r\n  "mcpServers": {"workbuddy": {"command":"node", "args":["wb.mjs"],}, /* keep */},\r\n  "other": [{"nested":true,}],\r\n}\r\n';
    const f = installerFixture(source);
    expect(configureHubMcp({ ...f, action: 'status' }).status).toBe('unconfigured');
    expect(configureHubMcp({ ...f, action: 'apply' })).toMatchObject({ status: 'configured', applied: true, server: 'subagent-hub' });
    const installed = read(f.config);
    expect(installed).toContain('"workbuddy": {"command":"node", "args":["wb.mjs"],}, /* keep */');
    expect(installed).toContain('"other": [{"nested":true,}],\r\n');
    const server = JSON.parse(read(f.state)).server;
    expect(server.args).toEqual([expect.stringMatching(/scripts[\\/]hub-mcp-server\.mjs$/), '--data-dir', f.dataDir, '--profile', 'all']);
    expect(server.enabledTools).toEqual(['offload_fast_task', 'delegate_heavy_subagent', 'abort_subagent', 'get_task_status', 'offload_file_analysis', 'hub_inspect_health', 'hub_propose_or_apply_tuning', 'request_agy_official_advisory', 'settle_agy_official_advisory', 'submit_and_wait', 'get_worker_capabilities', 'read_manifest', 'swarm_control', 'boss_advisor_status', 'boss_advisor_facts', 'boss_advisor_poll_once', 'boss_advisor_emergency_stop', 'boss_manager_inbox', 'boss_manager_claim', 'boss_manager_report']);
    expect(server.tools).toEqual({ offload_fast_task: { eager: true }, delegate_heavy_subagent: { eager: true }, abort_subagent: { eager: true }, get_task_status: { eager: true }, offload_file_analysis: { eager: true }, hub_inspect_health: { eager: true }, hub_propose_or_apply_tuning: { eager: true }, request_agy_official_advisory: { eager: true }, settle_agy_official_advisory: { eager: true }, submit_and_wait: { eager: true }, get_worker_capabilities: { eager: true }, read_manifest: { eager: true }, swarm_control: { eager: true }, boss_advisor_status: { eager: true }, boss_advisor_facts: { eager: true }, boss_advisor_poll_once: { eager: true }, boss_advisor_emergency_stop: { eager: true }, boss_manager_inbox: { eager: true }, boss_manager_claim: { eager: true }, boss_manager_report: { eager: true } });
    expect(configureHubMcp({ ...f, action: 'apply' }).status).toBe('unchanged');
    expect(configureHubMcp({ ...f, action: 'status' })).toMatchObject({ status: 'configured', applied: true });
    expect(configureHubMcp({ ...f, action: 'restore' })).toMatchObject({ status: 'restored', applied: false });
    expect(read(f.config)).toBe(source);
  });

  it.each(['', ' \t\r\n', '// MCP server configuration\n// Edit below', '\ufeff/* MCP help */\r\n// Schema details\r\n'])(
    'initializes a trivia-only config and restores its exact original bytes: %j',
    (source) => {
      const f = installerFixture(source);
      expect(configureHubMcp({ ...f, action: 'apply' }).status).toBe('configured');
      expect(read(f.config)).toContain(source);
      expect(read(f.backup)).toBe(source);
      expect(configureHubMcp({ ...f, action: 'restore' }).status).toBe('restored');
      expect(read(f.config)).toBe(source);
    },
  );

  it('removes an originally absent config on exact restore and allows reinstall', () => {
    const f = installerFixture(null);
    configureHubMcp({ ...f, action: 'apply' });
    expect(fs.existsSync(f.config)).toBe(true);
    configureHubMcp({ ...f, action: 'restore' });
    expect(fs.existsSync(f.config)).toBe(false);
    expect(configureHubMcp({ ...f, action: 'restore' }).status).toBe('unchanged');
    configureHubMcp({ ...f, action: 'apply' });
    expect(configureHubMcp({ ...f, action: 'status' }).applied).toBe(true);
  });

  it('restores only its own server when another server was added later', () => {
    const f = installerFixture('{"mcpServers":{"existing":{"command":"original"}},"other":1}\n');
    configureHubMcp({ ...f, action: 'apply' });
    const edited = JSON.parse(read(f.config));
    edited.mcpServers.added = { serverUrl: 'https://example.test/mcp' };
    edited.other = 2;
    fs.writeFileSync(f.config, JSON.stringify(edited));
    expect(configureHubMcp({ ...f, action: 'restore' }).preservedOtherEdits).toBe(true);
    expect(JSON.parse(read(f.config))).toEqual({ mcpServers: { existing: { command: 'original' }, added: { serverUrl: 'https://example.test/mcp' } }, other: 2 });
  });

  it('refuses to overwrite an unmanaged subagent-hub server', () => {
    const f = installerFixture();
    configureHubMcp({ ...f, action: 'apply' });
    const server = JSON.parse(read(f.state)).server;
    configureHubMcp({ ...f, action: 'restore' });
    fs.writeFileSync(f.config, JSON.stringify({ mcpServers: { 'subagent-hub': server } }));
    const original = read(f.config);
    expect(configureHubMcp({ ...f, action: 'status' }).status).toBe('unmanaged');
    expect(() => configureHubMcp({ ...f, action: 'apply' })).toThrow('CONFIG_CONFLICT');
    expect(read(f.config)).toBe(original);
  });

  it.each(['apply', 'restore'])('refuses %s after an outside edit to its server', (action) => {
    const f = installerFixture();
    configureHubMcp({ ...f, action: 'apply' });
    const edited = JSON.parse(read(f.config));
    edited.mcpServers['subagent-hub'].disabled = true;
    fs.writeFileSync(f.config, JSON.stringify(edited));
    const original = read(f.config);
    expect(configureHubMcp({ ...f, action: 'status' }).status).toBe('conflict');
    expect(() => configureHubMcp({ ...f, action: action as any })).toThrow(action === 'apply' ? 'CONFIG_CONFLICT' : 'RESTORE_REFUSED');
    expect(read(f.config)).toBe(original);
  });

  it.each(['{"mcpServers":[]}', '{"mcpServers":null}', '{"mcpServers":{},"mcpServers":{}}', '{broken}', '[]', '/* unfinished', '// Help\nnot JSON'])(
    'rejects malformed configuration without writing: %s',
    (source) => {
      const f = installerFixture(source);
      expect(() => configureHubMcp({ ...f, action: 'apply' })).toThrow();
      expect(read(f.config)).toBe(source);
      expect(fs.existsSync(f.state)).toBe(false);
    },
  );

  it('rejects a corrupt backup instead of overwriting the config', () => {
    const f = installerFixture();
    configureHubMcp({ ...f, action: 'apply' });
    const installed = read(f.config);
    fs.writeFileSync(f.backup, '{"changed":true}');
    expect(() => configureHubMcp({ ...f, action: 'restore' })).toThrow('BACKUP_INVALID');
    expect(read(f.config)).toBe(installed);
  });

  it('rejects a linked config directory and a held lock', () => {
    const f = installerFixture();
    const linked = path.join(f.root, 'linked');
    fs.symlinkSync(path.dirname(f.config), linked, process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => configureHubMcp({ ...f, config: path.join(linked, 'mcp_config.json'), action: 'apply' })).toThrow('UNSAFE_PATH');
    expect(read(f.config)).toBe('{}\n');
    const busy = installerFixture();
    fs.mkdirSync(path.dirname(busy.state), { recursive: true });
    fs.writeFileSync(path.join(path.dirname(busy.state), 'lock'), '');
    expect(() => configureHubMcp({ ...busy, action: 'apply' })).toThrow('INSTALL_BUSY');
    expect(read(busy.config)).toBe('{}\n');
  });

  it('requires restoring before changing the data directory', () => {
    const f = installerFixture();
    configureHubMcp({ ...f, action: 'apply' });
    expect(() => configureHubMcp({ ...f, action: 'apply', dataDir: path.join(f.root, 'different') })).toThrow('CONFIG_CONFLICT');
  });

  it('parses explicit config and data paths and rejects ambiguous arguments', () => {
    expect(parseHubMcpArgs(['apply', '--config', 'folder with spaces/mcp_config.json', '--data-dir', 'other folder']))
      .toEqual({ action: 'apply', config: 'folder with spaces/mcp_config.json', dataDir: 'other folder' });
    expect(parseHubMcpArgs([])).toEqual({ action: 'status' });
    expect(() => parseHubMcpArgs(['unknown'])).toThrow('INVALID_ARGUMENT');
    expect(() => parseHubMcpArgs(['apply', '--config'])).toThrow('INVALID_ARGUMENT');
    expect(() => parseHubMcpArgs(['apply', '--config', 'a', '--config', 'b'])).toThrow('INVALID_ARGUMENT');
  });
});
