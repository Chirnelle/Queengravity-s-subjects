/** REQ-053 Micro 08 — hub MCP get_task_status and delegate soft-timeout recovery. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildHubTools } from '../../scripts/hub-mcp-schema.mjs';
import { createHubServer } from '../../scripts/hub-mcp-server.mjs';

vi.setConfig({ testTimeout: 15000, hookTimeout: 15000 });

const directories: string[] = [];
const clients: Client[] = [];
const servers: http.Server[] = [];

function directory() {
  const value = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hub-mcp-recov-'));
  directories.push(value);
  return value;
}

function snapshot(overrides: any = {}) {
  return {
    version: 1,
    state: {
      version: 1,
      routing: { allowAgentPickEngine: true, lockedTarget: 'free_first' },
      workbuddy: { enabled: true, selectedModel: 'wb-default', allowAutoModelSwitch: true, allowedAutoModels: [] },
      ...overrides,
    },
    providers: [],
    tiers: {},
    cliReady: true,
  };
}

async function fixture(overrides: any = {}) {
  const dataDirectory = directory();
  const runtime = {
    version: 1, port: 1, pid: process.pid,
    instance: randomUUID(), token: randomBytes(32).toString('hex'),
  };
  fs.mkdirSync(path.join(dataDirectory, 'hub'), { recursive: true });
  fs.writeFileSync(path.join(dataDirectory, 'hub', 'runtime.json'), JSON.stringify(runtime));
  const f: any = {
    dataDirectory,
    runtime,
    requests: [] as { url?: string; body: any }[],
    state: snapshot(overrides.state),
    delegateDelayMs: 0,
    delegateResult: { ok: true, taskId: 'task-fast', text: 'Fast answer.', provider: 'p', model: 'm', spent: '0', tokens: {}, sessionId: 'sess-fast' },
  };
  const server = http.createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : undefined;
    f.requests.push({ url: req.url, body });
    expect(req.headers.authorization).toBe(`Bearer ${runtime.token}`);
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/_hub/state') { res.end(JSON.stringify(f.state)); return; }
    if (req.url === '/_hub/delegate') {
      const delay = f.delegateDelayMs;
      const result = f.delegateResult;
      if (delay > 0) {
        setTimeout(() => {
          if (!res.destroyed) res.end(JSON.stringify(result));
        }, delay).unref?.();
        return;
      }
      res.end(JSON.stringify(result));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  f.runtime = { ...runtime, port: (server.address() as AddressInfo).port };
  fs.writeFileSync(path.join(dataDirectory, 'hub', 'runtime.json'), JSON.stringify(f.runtime));
  return f;
}

async function connect(f: any, serverOptions: any = {}) {
  const server = createHubServer({ dataDirectory: f.dataDirectory }, serverOptions);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'hub-mcp-recovery-test', version: '1.0.0' });
  clients.push(client);
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

function parseText(result: any) {
  return JSON.parse(String(result?.content?.[0]?.text ?? ''));
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  for (const root of directories.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('REQ-053 hub MCP recovery', () => {
  it('exposes get_task_status last with optional task_id and closed schema', () => {
    const names = buildHubTools(null).map((tool) => tool.name);
    expect(names).toEqual(['offload_fast_task', 'delegate_heavy_subagent', 'abort_subagent', 'get_task_status']);
    const tool = buildHubTools(null).find((t) => t.name === 'get_task_status');
    expect((tool?.inputSchema as any).properties.task_id).toMatchObject({ type: 'string', minLength: 1 });
    expect((tool?.inputSchema as any).required).toBeUndefined();
    expect((tool?.inputSchema as any).additionalProperties).toBe(false);
  });

  it('reads a task by id, lists tasks, and rejects missing/invalid arguments', async () => {
    const task = {
      taskId: 't-1', title: 'fix bug', tool: 'delegate_heavy_subagent', status: 'running',
      provider: 'workbuddy-intl', model: 'Fast', cwd: 'C:/tmp/proj',
      startedAt: '2026-12-23T00:00:00.000Z', updatedAt: '2026-12-23T00:01:00.000Z',
      messages: [{ role: 'assistant', text: 'partial answer', at: '2026-12-23T00:01:00.000Z' }],
      logs: ['attempt: x'],
    };
    const f = await fixture({ state: { tasks: [task] } });
    const client = await connect(f);

    const found: any = await client.callTool({ name: 'get_task_status', arguments: { task_id: 't-1' } });
    expect(found.isError).toBeFalsy();
    const payload = parseText(found);
    expect(payload.ok).toBe(true);
    expect(payload.found).toBe(true);
    expect(payload.task.taskId).toBe('t-1');
    expect(payload.task.status).toBe('running');
    expect(payload.task.lastMessage).toBe('partial answer');
    expect(payload.task.logs).toContain('attempt: x');

    const list: any = await client.callTool({ name: 'get_task_status', arguments: {} });
    expect(list.isError).toBeFalsy();
    expect(parseText(list).tasks.map((t: any) => t.taskId)).toContain('t-1');

    const missing: any = await client.callTool({ name: 'get_task_status', arguments: { task_id: 'missing' } });
    expect(missing.isError).toBe(true);
    expect(parseText(missing).code).toBe('TASK_NOT_FOUND');

    const extra: any = await client.callTool({ name: 'get_task_status', arguments: { task_id: 't-1', extra: 1 } });
    expect(extra.isError).toBe(true);
    const empty: any = await client.callTool({ name: 'get_task_status', arguments: { task_id: '' } });
    expect(empty.isError).toBe(true);
  });

  it('soft-times out delegate within 30ms, reports running task, and releases same-cwd lock', async () => {
    const cwd = path.resolve(directory());
    const task = {
      taskId: 't-run', title: 'long task', tool: 'delegate_heavy_subagent', status: 'running',
      cwd, startedAt: '2026-12-23T00:00:00.000Z', updatedAt: '2026-12-23T00:01:00.000Z',
      messages: [], logs: [],
    };
    const f = await fixture({ state: { tasks: [task] } });
    f.delegateDelayMs = 500;
    f.delegateResult = { ok: true, taskId: 't-late', text: 'late' };
    const client = await connect(f, { delegateTimeoutMs: 30 });

    const started = Date.now();
    const timedOut: any = await client.callTool({
      name: 'delegate_heavy_subagent',
      arguments: { prompt: 'x', cwd },
    });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(timedOut.isError).toBe(true);
    const payload = parseText(timedOut);
    expect(payload.code).toBe('DELEGATE_SOFT_TIMEOUT');
    expect(payload.timeout_ms).toBe(30);
    expect(payload.task_id).toBe('t-run');
    expect(payload.task_status).toBe('running');
    expect(typeof payload.hint).toBe('string');
    expect(payload.hint.length).toBeGreaterThan(0);
    expect(typeof payload.routing_status).toBe('string');

    f.delegateDelayMs = 0;
    f.delegateResult = { ok: true, taskId: 'task-fast', text: 'Fast answer.', provider: 'p', model: 'm', spent: '0', tokens: {}, sessionId: 'sess-fast' };
    const retry: any = await client.callTool({
      name: 'delegate_heavy_subagent',
      arguments: { prompt: 'y', cwd },
    });
    const retryText = String(retry?.content?.[0]?.text ?? '');
    expect(retryText).not.toContain('PARALLEL_SAME_CWD_FORBIDDEN');
    expect(retry.isError).toBeFalsy();
    expect(retryText).toContain('Fast answer.');
  });
});
