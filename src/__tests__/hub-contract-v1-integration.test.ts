/**
 * REQ-015 Contract v1 integration tests (Stage B2b).
 * Hermetic HTTP-level coverage: packet validation, dispatch envelope, reporting,
 * artifact offloading, trailer acceptance and dispatch guards/failure classes.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

import { createHubRuntime, type HubRuntime } from '../hub/index';
import { CONTRACT_VERSION, type TaskPacket } from '../hub/contractV1';

vi.setConfig({ testTimeout: 20000, hookTimeout: 20000 });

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

function makeDataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-contract-v1-'));
  dirs.push(dir);
  return dir;
}

async function makeRuntime(env: NodeJS.ProcessEnv = {}): Promise<{ runtime: HubRuntime; dataDir: string }> {
  const dataDir = makeDataDir();
  const runtime = await createHubRuntime({ dataDir, cliReady: true, watch: false, env });
  runtimes.push(runtime);
  return { runtime, dataDir };
}

function hubFetch(
  port: number,
  token: string,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: pathname,
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(payload !== undefined
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) });
          } catch {
            resolve({ status: res.statusCode ?? 0, json: text });
          }
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function makePacket(dataDir: string, overrides: Partial<TaskPacket> = {}): TaskPacket {
  return {
    packetId: 'pkt-1',
    title: 'Integration task',
    objective: 'Implement the requested change',
    writeDomain: dataDir,
    permissionMode: 'acceptEdits',
    tool: 'delegate_heavy_subagent',
    allowedPaths: ['src/a.ts'],
    allowNoChanges: true,
    inputRefs: [{ kind: 'report', path: 'notes.md', sha256: '0'.repeat(64), bytes: 5, offloaded: false }],
    acceptanceCriteria: ['All checks pass', 'Report via SubagentReport'],
    retry: { envRetries: 2, codeRepairRounds: 2, fallbackOn: ['429'] },
    tier: 'duo',
    contractVersion: CONTRACT_VERSION,
    ...overrides,
  };
}

function makeTaskResult(overrides: Record<string, unknown> = {}): any {
  return {
    taskId: 'task-1',
    sessionId: 'sess-1',
    text: 'Work completed.',
    tokens: { input: 12, output: 7 },
    ...overrides,
  };
}

function trailer(fields: Record<string, unknown>): string {
  return `<subagent_report>${JSON.stringify(fields)}</subagent_report>`;
}

describe('REQ-015 Contract v1 HTTP integration', () => {
  it('valid delegate packet returns 200 with correct dispatch request, report and accepted contract', async () => {
    const { runtime, dataDir } = await makeRuntime();
    const packet = makePacket(dataDir);
    const text = `Work completed.\n${trailer({ status: 'completed', summary: 'Work completed.' })}`;
    const spy = vi.spyOn(runtime.tasks, 'runDelegate').mockResolvedValue(makeTaskResult({ text }));

    const res = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/delegate', { packet });
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.text).toBe(text);
    expect(spy).toHaveBeenCalledTimes(1);

    const request = spy.mock.calls[0][0] as any;
    expect(request.cwd).toBe(dataDir);
    expect(request.prompt).toContain(packet.objective);
    expect(request.prompt).toContain(packet.acceptanceCriteria[0]);
    expect(request.prompt).toContain('<subagent_report>');
    expect(request.permission_mode).toBe(packet.permissionMode);
    expect(JSON.stringify(request.files)).toContain('notes.md');

    expect(res.json.report).toMatchObject({
      packetId: packet.packetId,
      taskId: 'task-1',
      sessionId: 'sess-1',
      contractVersion: CONTRACT_VERSION,
    });
    expect(res.json.contract).toMatchObject({ version: CONTRACT_VERSION, accepted: true });
  });

  it('offloads a large result to a sanitized artifact and bounds the summary', async () => {
    const { runtime, dataDir } = await makeRuntime();
    const packet = makePacket(dataDir, { packetId: 'pkt-large' });
    const secret = 'sk-abcdefghijklmnopqrstuvwxyz0123456789';
    const text = `${secret}\n${'output line\n'.repeat(300)}\n${trailer({ summary: 'x'.repeat(4000) })}`;
    vi.spyOn(runtime.tasks, 'runDelegate').mockResolvedValue(makeTaskResult({ taskId: 'task-large', text }));

    const res = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/delegate', { packet });
    expect(res.status).toBe(200);
    const artifacts: any[] = res.json.report.artifacts;
    const stdout = artifacts.find((a) => String(a.path).replace(/\\/g, '/').endsWith('stdout.log'));
    expect(stdout).toBeTruthy();
    expect(stdout.offloaded).toBe(true);
    expect(String(stdout.path).replace(/\\/g, '/')).toContain('artifacts/task-large/pkt-large/stdout.log');

    const absPath = path.isAbsolute(stdout.path) ? stdout.path : path.join(runtime.hubDir, stdout.path);
    expect(fs.existsSync(absPath)).toBe(true);
    expect(fs.readFileSync(absPath, 'utf8')).not.toContain(secret);
    expect(res.json.report.summary.length).toBeLessThanOrEqual(3200);
  });

  it('accepts a trailer changedPath inside allowedPaths', async () => {
    const { runtime, dataDir } = await makeRuntime();
    const packet = makePacket(dataDir, { packetId: 'pkt-trailer-ok' });
    const text = `done\n${trailer({ status: 'completed', summary: 'ok', changedPaths: ['src/a.ts'] })}`;
    vi.spyOn(runtime.tasks, 'runDelegate').mockResolvedValue(makeTaskResult({ taskId: 'task-ok', text }));

    const res = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/delegate', { packet });
    expect(res.status).toBe(200);
    expect(res.json.report.changedPaths).toContain('src/a.ts');
    expect(res.json.contract.accepted).toBe(true);
  });

  it('rejects trailer changedPaths outside allowedPaths or escaping writeDomain', async () => {
    for (const changedPath of ['src/b.ts', '../../etc/passwd']) {
      const { runtime, dataDir } = await makeRuntime();
      const packet = makePacket(dataDir, { packetId: 'pkt-trailer-bad' });
      const text = `done\n${trailer({ status: 'completed', summary: 'ok', changedPaths: [changedPath] })}`;
      vi.spyOn(runtime.tasks, 'runDelegate').mockResolvedValue(makeTaskResult({ taskId: 'task-bad', text }));

      const res = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/delegate', { packet });
      expect(res.status).toBe(422);
      expect(res.json.ok).toBe(false);
      expect(res.json.code).toBe('OUT_OF_SCOPE_WRITE');
      expect(res.json.report).toMatchObject({ status: 'failed', failure: { code: 'OUT_OF_SCOPE_WRITE' } });
      expect(res.json.contract.accepted).toBe(false);
      expect((res.json.contract.reasons as string[]).join('\n')).toContain('changedPath not allowed');
    }
  });

  it('400 INVALID_TASK_PACKET when writeDomain is missing', async () => {
    const { runtime, dataDir } = await makeRuntime();
    const packet = makePacket(dataDir, { writeDomain: '' });
    const spy = vi.spyOn(runtime.tasks, 'runDelegate').mockResolvedValue(makeTaskResult());

    const res = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/delegate', { packet });
    expect(res.status).toBe(400);
    expect(res.json.code).toBe('INVALID_TASK_PACKET');
    expect(spy).not.toHaveBeenCalled();
  });

  it('400 TOOL_ROUTE_MISMATCH when packet tool does not match the route', async () => {
    const { runtime, dataDir } = await makeRuntime();
    const packet = makePacket(dataDir); // tool = delegate_heavy_subagent
    const spy = vi.spyOn(runtime.tasks, 'runOffload').mockResolvedValue(makeTaskResult());

    const res = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/offload', { packet });
    expect(res.status).toBe(400);
    expect(res.json.code).toBe('TOOL_ROUTE_MISMATCH');
    expect(spy).not.toHaveBeenCalled();
  });

  it('422 DEEPSEEK_SUBAGENT_FORBIDDEN for a deepseek engine packet', async () => {
    const { runtime, dataDir } = await makeRuntime();
    const packet = makePacket(dataDir, { engine: 'deepseek' });
    const spy = vi.spyOn(runtime.tasks, 'runDelegate').mockResolvedValue(makeTaskResult());

    const res = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/delegate', { packet });
    expect(res.status).toBe(422);
    expect(res.json.code).toBe('DEEPSEEK_SUBAGENT_FORBIDDEN');
    expect(spy).not.toHaveBeenCalled();
  });

  it('409 SOLO_MODE_ACTIVE kills both dispatch routes before any task runs', async () => {
    const { runtime, dataDir } = await makeRuntime({ AGY_SOLO: '1' });
    const packet = makePacket(dataDir);
    const offload = vi.spyOn(runtime.tasks, 'runOffload').mockResolvedValue(makeTaskResult());
    const delegate = vi.spyOn(runtime.tasks, 'runDelegate').mockResolvedValue(makeTaskResult());

    const offloadRes = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/offload', { packet });
    expect(offloadRes.status).toBe(409);
    expect(offloadRes.json.code).toBe('SOLO_MODE_ACTIVE');

    const delegateRes = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/delegate', { packet });
    expect(delegateRes.status).toBe(409);
    expect(delegateRes.json.code).toBe('SOLO_MODE_ACTIVE');

    expect(offload).not.toHaveBeenCalled();
    expect(delegate).not.toHaveBeenCalled();
  });

  it('classifies a rate-limit dispatch failure as api/network with a structured report', async () => {
    const { runtime, dataDir } = await makeRuntime();
    const packet = makePacket(dataDir, { packetId: 'pkt-api' });
    const error = Object.assign(new Error('rate limit exceeded'), {
      status: 429, code: 'RATE_LIMIT_EXCEEDED', taskId: 'task-api',
    });
    vi.spyOn(runtime.tasks, 'runDelegate').mockRejectedValue(error);

    const res = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/delegate', { packet });
    expect(res.json.report.failure.kind).toBe('api/network');
    expect(res.json.contract.accepted).toBe(false);
  });

  it('classifies MAX_TURNS_EXCEEDED as terminal and non-retryable', async () => {
    const { runtime, dataDir } = await makeRuntime();
    const packet = makePacket(dataDir, { packetId: 'pkt-term' });
    const error = Object.assign(new Error('max turns exceeded'), {
      status: 422, code: 'MAX_TURNS_EXCEEDED', taskId: 'task-term',
    });
    vi.spyOn(runtime.tasks, 'runDelegate').mockRejectedValue(error);

    const res = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/delegate', { packet });
    expect(res.json.report.failure.kind).toBe('terminal');
    expect(res.json.report.failure.retryable).toBe(false);
  });
});
