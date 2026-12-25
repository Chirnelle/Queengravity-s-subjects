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
import {
  HUB_ORCHESTRATOR_TOOL_NAMES,
  HUB_TOOL_NAMES,
  buildHubInstructions,
  buildHubToolsForProfile,
  buildOrchestratorTools,
} from '../../scripts/hub-mcp-schema.mjs';
import { parseHubOptions } from '../../scripts/hub-mcp-server.mjs';

vi.setConfig({ testTimeout: 15000, hookTimeout: 15000 });

const script = fileURLToPath(new URL('../../scripts/hub-mcp-server.mjs', import.meta.url));
const directories: string[] = [];
const clients: Client[] = [];
const servers: http.Server[] = [];

function directory(): string {
  const value = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hub-mcp-orch-test-'));
  directories.push(value);
  return value;
}

function writeRuntime(dataDirectory: string, overrides: Record<string, unknown> = {}, existing?: any) {
  const runtime = {
    version: 1,
    port: 1,
    pid: process.pid,
    instance: randomUUID(),
    token: randomBytes(32).toString('hex'),
    ...(existing || {}),
    ...overrides,
  };
  fs.mkdirSync(path.join(dataDirectory, 'hub'), { recursive: true });
  fs.writeFileSync(path.join(dataDirectory, 'hub', 'runtime.json'), JSON.stringify(runtime));
  return runtime;
}

const baseStats = {
  total: 1,
  done: 0,
  escalated: 0,
  skipped: 0,
  workerSwitches: 0,
  logicFailures: 0,
  reviewRejects: 0,
  workerFaults: 0,
  mainWakeups: 0,
  rpcRounds: 2,
  bytesReturnedToMain: 0,
  savedTokensEst: 120,
};

async function fixture(options: { waitResponses?: any[]; advisorStatus?: any; advisorFacts?: any; stateMode?: string } = {}) {
  const dataDirectory = directory();
  const runtime = writeRuntime(dataDirectory);
  const requests: Array<{ method?: string; url?: string; body?: any; headers?: Record<string, any> }> = [];
  const waitResponses = options.waitResponses ?? [
    {
      ok: true,
      runId: 'run-1',
      status: 'RUNNING',
      outcome: 'RUNNING',
      done: false,
      seq: 1,
      nextSinceSeq: 1,
      sinceSeq: 0,
      timedOut: false,
      events: [{ seq: 1, ts: '2026-12-19T00:00:00.000Z', type: 'task_started', taskId: 't1' }],
      stats: baseStats,
      manifests: [],
      escalations: [],
    },
    {
      ok: true,
      runId: 'run-1',
      status: 'ALL_DONE',
      outcome: 'ALL_DONE',
      done: true,
      seq: 2,
      nextSinceSeq: 2,
      sinceSeq: 1,
      timedOut: false,
      events: [],
      stats: { ...baseStats, done: 1, mainWakeups: 1 },
      manifests: [],
      escalations: [],
      leaks: [
        { note: `token=${runtime.token}` },
        ...Array.from({ length: 5 }, () => ({ blob: 'x'.repeat(3000) })),
      ],
    },
  ];
  let waitIndex = 0;
  const server = http.createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    let body: any;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    requests.push({ method: req.method, url: req.url, body, headers: req.headers });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/_hub/state') {
      res.end(
        JSON.stringify({
          version: 1,
          state: {
            routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
            ...(options.advisorStatus || options.stateMode
              ? { architecture: { mode: options.stateMode ?? 'boss' } }
              : {}),
          },
          ...(options.advisorStatus ? { advisor: options.advisorStatus } : {}),
        }),
      );
      return;
    }
    if (req.method === 'GET' && req.url === '/_hub/advisor/status') {
      res.end(
        JSON.stringify({
          ok: true,
          advisor: options.advisorStatus ?? { leadActive: false, leadScopes: [] },
        }),
      );
      return;
    }
    if (req.method === 'GET' && req.url === '/_hub/advisor/facts') {
      res.end(
        JSON.stringify({
          ok: true,
          ...(options.advisorFacts ?? { facts: { workspace_id: 'ws_fixture' } }),
        }),
      );
      return;
    }
    if (req.method === 'POST' && req.url === '/_hub/advisor/emergency-stop') {
      res.end(JSON.stringify({ ok: true, stopped: true, reason: body?.reason ?? null }));
      return;
    }
    if (req.method === 'GET' && req.url === '/_hub/orchestrator/capabilities') {
      const sessionHeader = req.headers['x-agy-session-id'];
      const capSession = typeof sessionHeader === 'string' && sessionHeader ? sessionHeader : null;
      res.end(
        JSON.stringify({
          ok: true,
          ...(capSession ? { sessionId: capSession } : {}),
          architecture: { mode: capSession ? 'boss' : 'orchestrator', blocked: false },
          peerReview: null,
          routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
          workers: [],
          tiers: { tier_fast: 0, tier_standard: 0, tier_reasoning: 0 },
          workerCount: 0,
          note: `secret ${runtime.token}`,
        }),
      );
      return;
    }
    if (req.method === 'POST' && req.url === '/_hub/orchestrator/runs') {
      res.end(JSON.stringify({ ok: true, runId: 'run-1', status: 'RUNNING', workers: 2 }));
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/_hub/orchestrator/runs/run-1/wait')) {
      const response = waitResponses[Math.min(waitIndex, waitResponses.length - 1)];
      waitIndex += 1;
      res.end(JSON.stringify(response));
      return;
    }
    if (req.method === 'GET' && req.url === '/_hub/orchestrator/runs/run-1/manifests/t1') {
      res.end(
        JSON.stringify({
          ok: true,
          runId: 'run-1',
          taskId: 't1',
          manifest: { taskId: 't1', status: 'DONE', summary: 'manifest ok' },
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: 'not found' }));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const updated = writeRuntime(dataDirectory, { port }, runtime);
  return { dataDirectory, runtime: updated, requests };
}

async function connect(
  dataDirectory: string,
  profile?: string,
  options: { sessionId?: string; env?: Record<string, string> } = {},
) {
  const args = [script, '--data-dir', dataDirectory];
  if (profile) args.push('--profile', profile);
  if (options.sessionId) args.push('--session-id', options.sessionId);
  const cleanEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') cleanEnv[key] = value;
  }
  for (const key of [
    'AGY_SOLO',
    'AGY_DELEGATION_DEPTH',
    'AGY_SESSION_ID',
    'AGY_CONVERSATION_ID',
    'HUB_SESSION_ID',
    'HUB_CONVERSATION_ID',
  ]) {
    delete cleanEnv[key];
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args,
    stderr: 'pipe',
    env: { ...cleanEnv, ...(options.env ?? {}) },
  });
  const transcript: string[] = [];
  let stderr = '';
  transport.onmessage = (message) => transcript.push(JSON.stringify(message));
  transport.stderr?.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  const client = new Client({ name: 'hub-mcp-orchestrator-test', version: '1.0.0' });
  clients.push(client);
  await client.connect(transport);
  return { client, transcript, stderr: () => stderr };
}

afterEach(async () => {
  for (const client of clients.splice(0)) {
    try {
      await client.close();
    } catch {
      /* ignore */
    }
  }
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }
  for (const root of directories.splice(0)) {
    expect(path.basename(root)).toMatch(/^agy-hub-mcp-orch-test-/);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('Batch 2 — MCP orchestrator schema and CLI profile', () => {
  it('parses --profile while preserving default legacy and rejects invalid profiles', () => {
    expect(parseHubOptions([]).profile).toBeUndefined();
    expect(parseHubOptions(['--data-dir', path.join(os.tmpdir(), 'x')]).dataDirectory).toBe(
      path.resolve(os.tmpdir(), 'x'),
    );
    expect(parseHubOptions(['--profile', 'orchestrator']).profile).toBe('orchestrator');
    expect(parseHubOptions(['--data-dir', '.', '--profile', 'all']).profile).toBe('all');
    expect(() => parseHubOptions(['--profile'])).toThrow('Usage');
    expect(() => parseHubOptions(['--profile', 'bogus'])).toThrow('Usage');
    expect(() => parseHubOptions(['--other', 'x'])).toThrow('Usage');
  });

  it('keeps profile tool lists disjoint and advertises orchestrator schemas + instructions', () => {
    expect(buildHubToolsForProfile('legacy', null).map((tool: any) => tool.name)).toEqual(HUB_TOOL_NAMES);
    expect(buildHubToolsForProfile('orchestrator', null).map((tool: any) => tool.name)).toEqual(
      HUB_ORCHESTRATOR_TOOL_NAMES,
    );
    expect(buildHubToolsForProfile('all', null).map((tool: any) => tool.name)).toEqual([
      ...HUB_TOOL_NAMES,
      ...HUB_ORCHESTRATOR_TOOL_NAMES,
    ]);
    const first = buildOrchestratorTools(null);
    const second = buildOrchestratorTools(null);
    expect(first).not.toBe(second);
    expect(first[0].inputSchema.anyOf).toEqual([{ required: ['dag'] }, { required: ['goal', 'tasks'] }]);
    expect(first[1].inputSchema.properties).toEqual({
      session_id: expect.objectContaining({ type: 'string' }),
    });
    expect(first[2].inputSchema.required).toEqual(['run_id', 'task_id']);
    const instructions = buildHubInstructions(null, 'orchestrator');
    expect(instructions).toContain('submit_and_wait');
    expect(instructions).toContain('DEMIURGE MANDATORY TOOL USE');
    expect(instructions).toContain('get_worker_capabilities');
    expect(instructions).toContain('read_manifest');
    expect(buildHubInstructions(null, 'all')).toContain('offload_fast_task');
    expect(buildHubInstructions(null, 'all')).toContain('submit_and_wait');
    const allInstructions = buildHubInstructions(null, 'all');
    expect(allInstructions).toContain('boss_advisor_status');
    expect(allInstructions).toContain('boss_manager_inbox');
    expect(allInstructions).toContain('boss_manager_claim');
    expect(allInstructions).toContain('boss_manager_report');
    expect(allInstructions).toContain('Gemini lead');
    expect(buildHubInstructions(null, 'orchestrator')).toContain('boss_manager_report');
  });

  it('documents v4 advisor guard, payload and error-handling facts', () => {
    const text = buildHubInstructions(null, 'all');
    expect(text).toContain('compact target <=8KB, hard cap 16KB');
    expect(text).toContain('MCP isError:false');
    expect(text).toContain('All 7 boss_* tools accept optional session_id');
    expect(text).toContain('works without a session as a global Hub Advisor kill switch');
    expect(text).toContain('never returns 403 WRITE_PAUSED');
    expect(text).toContain('502 REPORT_DELIVERY_FAILED');
    expect(text).toContain('does not auto-abort claimed manager items');
    expect(text).toContain('poll_once rejected before queueing');
    expect(text).not.toContain('if reporting also returns 403 WRITE_PAUSED');
    expect(text).not.toContain('report FAILED with the error code');
  });

  it('lists orchestrator tools online and falls back online/offline, including --profile all', async () => {
    const f = await fixture();
    const online = await connect(f.dataDirectory, 'orchestrator');
    const tools = await online.client.listTools();
    expect(tools.tools.map((tool: any) => tool.name)).toEqual(HUB_ORCHESTRATOR_TOOL_NAMES);

    const all = await connect(f.dataDirectory, 'all');
    const allTools = await all.client.listTools();
    expect(allTools.tools.map((tool: any) => tool.name)).toEqual([
      ...HUB_TOOL_NAMES,
      ...HUB_ORCHESTRATOR_TOOL_NAMES,
    ]);

    const offlineData = directory();
    const offline = await connect(offlineData, 'orchestrator');
    const offlineTools = await offline.client.listTools();
    expect(offlineTools.tools.map((tool: any) => tool.name)).toEqual(HUB_ORCHESTRATOR_TOOL_NAMES);
  });
});

describe('Batch 2 — MCP orchestrator tool gateway', () => {
  it('proxies capabilities (redacted), manifest reads, rejects legacy tools and invalid args before HTTP', async () => {
    const f = await fixture();
    const { client, transcript } = await connect(f.dataDirectory, 'orchestrator');

    const caps: any = await client.callTool({ name: 'get_worker_capabilities', arguments: {} });
    expect(caps.isError).toBeUndefined();
    expect(caps.content[0].text.length).toBeLessThanOrEqual(10000);
    expect(caps.content[0].text).not.toContain(f.runtime.token);
    const parsedCaps = JSON.parse(caps.content[0].text);
    expect(parsedCaps).toMatchObject({ ok: true, architecture: { mode: 'orchestrator', blocked: false } });
    expect(parsedCaps.note).toContain('[redacted]');

    const manifest: any = await client.callTool({
      name: 'read_manifest',
      arguments: { run_id: 'run-1', task_id: 't1' },
    });
    expect(manifest.isError).toBeUndefined();
    expect(JSON.parse(manifest.content[0].text)).toMatchObject({
      ok: true,
      runId: 'run-1',
      taskId: 't1',
      manifest: { status: 'DONE', summary: 'manifest ok' },
    });

    const before = f.requests.length;
    const badManifest: any = await client.callTool({
      name: 'read_manifest',
      arguments: { run_id: 'run-1', task_id: '../escape' },
    });
    expect(badManifest.isError).toBe(true);
    const legacy: any = await client.callTool({
      name: 'offload_fast_task',
      arguments: { prompt: 'legacy should be hidden' },
    });
    expect(legacy.isError).toBe(true);
    const badSubmit: any = await client.callTool({
      name: 'submit_and_wait',
      arguments: { goal: 'missing tasks', timeout_ms: 1000 },
    });
    expect(badSubmit.isError).toBe(true);
    expect(f.requests.length).toBe(before);
    expect(transcript.join('\n')).not.toContain(f.runtime.token);
  });

  it('submit_and_wait creates a run, long-polls with progress heartbeats, loops until done and caps output <=10000 chars', async () => {
    const f = await fixture();
    const { client, transcript } = await connect(f.dataDirectory, 'orchestrator');
    const progress: any[] = [];
    const result: any = await client.callTool(
      {
        name: 'submit_and_wait',
        arguments: {
          goal: 'Orchestrate two steps',
          tasks: [{ taskId: 't1', title: 'Step 1' }],
          maxParallel: 2,
          timeout_ms: 5000,
        },
      },
      undefined,
      {
        onprogress: (event: any) => progress.push(event),
      } as any,
    );
    expect(result.isError).toBeUndefined();
    const text = result.content[0].text as string;
    expect(text.length).toBe(10000);
    expect(text.endsWith('…')).toBe(true);
    expect(text).not.toContain(f.runtime.token);
    expect(progress.length).toBeGreaterThanOrEqual(2);
    expect(progress.some((event) => typeof event?.progress === 'number' && event.progress >= 2)).toBe(true);

    const createReq = f.requests.find(
      (request) => request.method === 'POST' && request.url === '/_hub/orchestrator/runs',
    );
    expect(createReq?.body).toEqual({
      goal: 'Orchestrate two steps',
      tasks: [{ taskId: 't1', title: 'Step 1' }],
      maxParallel: 2,
    });
    const waits = f.requests.filter((request) =>
      String(request.url || '').startsWith('/_hub/orchestrator/runs/run-1/wait?'),
    );
    expect(waits).toHaveLength(2);
    expect(new URL(waits[0].url!, 'http://127.0.0.1').searchParams.get('sinceSeq')).toBe('0');
    expect(new URL(waits[1].url!, 'http://127.0.0.1').searchParams.get('sinceSeq')).toBe('1');
    for (const wait of waits) {
      const timeoutMs = Number(new URL(wait.url!, 'http://127.0.0.1').searchParams.get('timeoutMs'));
      expect(timeoutMs).toBeGreaterThan(0);
      expect(timeoutMs).toBeLessThanOrEqual(25000);
    }
    expect(transcript.join('\n')).not.toContain(f.runtime.token);
  });
});

describe('Batch 2 — MCP session scoping, fallback and emergency stop', () => {
  it('passes session_id for capabilities and rejects configured session mismatch', async () => {
    const f = await fixture();
    const { client } = await connect(f.dataDirectory, 'all');
    const caps: any = await client.callTool({
      name: 'get_worker_capabilities',
      arguments: { session_id: 'sess-arg' },
    });
    expect(caps.isError).toBeUndefined();
    const parsed = JSON.parse(caps.content[0].text);
    expect(parsed).toMatchObject({ ok: true, sessionId: 'sess-arg', architecture: { mode: 'boss' } });
    const capsReq = f.requests.find((r) => r.url === '/_hub/orchestrator/capabilities');
    expect(capsReq?.headers?.['x-agy-session-id']).toBe('sess-arg');

    const scoped = await connect(f.dataDirectory, 'all', { sessionId: 'sess-configured' });
    const mismatch: any = await scoped.client.callTool({
      name: 'get_worker_capabilities',
      arguments: { session_id: 'sess-other' },
    });
    expect(mismatch.isError).toBe(true);
    expect(mismatch.content[0].text).toMatch(/SESSION_OUT_OF_SCOPE|scoped to the current session/);
    const advisorMismatch: any = await scoped.client.callTool({
      name: 'boss_advisor_status',
      arguments: { session_id: 'sess-other' },
    });
    expect(advisorMismatch.isError).toBe(true);
    expect(advisorMismatch.content[0].text).toMatch(/SESSION_OUT_OF_SCOPE|scoped to the current session/);
  });

  it('infers a unique active lead scope for sessionless calls and emits SESSION_REQUIRED when ambiguous', async () => {
    const f = await fixture({
      advisorStatus: {
        leadActive: true,
        leadScopes: [{ allowedSessionIds: ['sess-lead'], primarySessionId: 'sess-lead' }],
      },
    });
    const { client } = await connect(f.dataDirectory, 'all');
    const caps: any = await client.callTool({ name: 'get_worker_capabilities', arguments: {} });
    expect(caps.isError).toBeUndefined();
    const parsed = JSON.parse(caps.content[0].text);
    expect(parsed).toMatchObject({ ok: true, sessionId: 'sess-lead', architecture: { mode: 'boss' } });
    const capsReq = f.requests.find((r) => r.url === '/_hub/orchestrator/capabilities');
    expect(capsReq?.headers?.['x-agy-session-id']).toBe('sess-lead');

    const status: any = await client.callTool({ name: 'boss_advisor_status', arguments: {} });
    expect(status.isError).toBeUndefined();
    expect(JSON.parse(status.content[0].text)).toMatchObject({ ok: true });
    const stateReqs = f.requests.filter((r) => r.url === '/_hub/state');
    expect(stateReqs.some((r) => r.headers?.['x-agy-session-id'] === 'sess-lead')).toBe(true);
    const statusReq = f.requests.find(
      (r) => r.url === '/_hub/advisor/status' && r.headers?.['x-agy-session-id'] === 'sess-lead',
    );
    expect(statusReq).toBeTruthy();

    const ambiguous = await fixture({
      advisorStatus: {
        leadActive: true,
        leadScopes: [{ allowedSessionIds: ['sess-A'] }, { allowedSessionIds: ['sess-B'] }],
      },
    });
    const ambClient = (await connect(ambiguous.dataDirectory, 'all')).client;
    const required: any = await ambClient.callTool({ name: 'boss_advisor_status', arguments: {} });
    expect(required.isError).toBe(true);
    expect(required.content[0].text).toMatch(/SESSION_REQUIRED|session_id is required/);
  });

  it('lets boss_advisor_emergency_stop run without a session or BOSS snapshot', async () => {
    const f = await fixture();
    const { client } = await connect(f.dataDirectory, 'all');
    const stopped: any = await client.callTool({
      name: 'boss_advisor_emergency_stop',
      arguments: { reason: 'global stop' },
    });
    expect(stopped.isError).toBeUndefined();
    expect(JSON.parse(stopped.content[0].text)).toMatchObject({
      ok: true,
      stopped: true,
      reason: 'global stop',
    });
    const stopReq = f.requests.find(
      (r) => r.method === 'POST' && r.url === '/_hub/advisor/emergency-stop',
    );
    expect(stopReq?.body).toEqual({ reason: 'global stop' });
    expect(stopReq?.headers?.['x-agy-session-id']).toBeUndefined();
  });
});
