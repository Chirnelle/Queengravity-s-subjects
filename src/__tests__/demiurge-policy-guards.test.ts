/**
 * Demiurge redesign — Ticket 01 strict TaskPacket policy + HTTP guard wiring.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

import { createHubRuntime, type HubRuntime } from '../hub/index';
import {
  CONTRACT_VERSION,
  ContractViolationError,
  applyArchitecturePolicyToPacket,
  buildDispatchEnvelope,
  parseTaskPacket,
  resolveArchitecturePolicy,
  validateTaskPacket,
  type TaskPacket,
} from '../hub/contractV1';

vi.setConfig({ testTimeout: 20000, hookTimeout: 20000 });

const dirs: string[] = [];
const runtimes: HubRuntime[] = [];

afterEach(async () => {
  for (const rt of runtimes.splice(0)) {
    try {
      await rt.stop();
    } catch {
      /* ignore */
    }
  }
  for (const dir of dirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  vi.restoreAllMocks();
});

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'demiurge-policy-'));
  dirs.push(dir);
  return dir;
}

const DEMIURGE = { mode: 'demiurge' } as any;

function rawPacket(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    packetId: 'pkt-1',
    title: 'Atomic change',
    objective: 'Change one file',
    writeDomain: 'C:/work/project',
    tool: 'delegate_heavy_subagent',
    permissionMode: 'acceptEdits',
    allowedPaths: ['src/a.ts'],
    acceptanceCriteria: ['unit tests pass'],
    contractVersion: CONTRACT_VERSION,
    ...overrides,
  };
}

function parse(overrides: Record<string, unknown> = {}): TaskPacket {
  const parsed = parseTaskPacket(rawPacket(overrides));
  if (!parsed.ok) throw new Error(`bad fixture: ${JSON.stringify(parsed.issues)}`);
  return parsed.packet;
}

function violation(fn: () => unknown): { code: string; status?: number; details?: Record<string, unknown> } {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ContractViolationError);
    return error as ContractViolationError;
  }
  throw new Error('expected ContractViolationError');
}

describe('Demiurge architecture policy', () => {
  it('exposes strict write guard limits while keeping legacy fields intact', () => {
    const demiurge = resolveArchitecturePolicy(DEMIURGE);
    expect(demiurge).toMatchObject({
      mode: 'demiurge',
      allowSubagents: true,
      canImplement: true,
      requiresPacket: false,
      requiresPacketForWrite: true,
      maxAllowedPaths: 3,
      maxTurnsCap: 10,
      maxDeadlineMs: 180_000,
      requireVerifyCriteria: true,
      allowWildcardWrite: false,
    });
    const orchestrator = resolveArchitecturePolicy({ mode: 'orchestrator' });
    expect(orchestrator.requiresPacketForWrite).toBeUndefined();
    expect(orchestrator.maxAllowedPaths).toBeUndefined();
  });

  it('accepts a valid Delegate packet and carries allowedPaths/deadline/stall budget in the envelope', () => {
    const packet = parse({ allowedPaths: ['src/a.ts', 'src/b.ts', 'src/c.ts'], maxTurns: 10 });
    const envelope = buildDispatchEnvelope(packet, { architectureState: DEMIURGE });
    expect(envelope.architecturePolicy?.mode).toBe('demiurge');
    expect(envelope.request.allowedPaths).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
    expect(envelope.request.deadlineMs).toBe(150_000);
    expect(envelope.request.stallTimeoutMs).toBe(90_000);

    const customDeadline = buildDispatchEnvelope(parse({ deadlineMs: 60_000 }), {
      architectureState: DEMIURGE,
    });
    expect(customDeadline.request.deadlineMs).toBe(60_000);
  });

  it('rejects wildcard, missing, and overly broad write paths with 422 codes', () => {
    const wildcard = violation(() =>
      applyArchitecturePolicyToPacket(parse({ allowedPaths: ['src/**'] }), DEMIURGE),
    );
    expect(wildcard).toMatchObject({ code: 'WILDCARD_WRITE_FORBIDDEN', status: 422 });
    expect(violation(() => applyArchitecturePolicyToPacket(parse({ allowedPaths: ['src/*.ts'] }), DEMIURGE)).code).toBe(
      'WILDCARD_WRITE_FORBIDDEN',
    );

    const missing = violation(() =>
      applyArchitecturePolicyToPacket(parse({ allowedPaths: [] }), DEMIURGE),
    );
    expect(missing).toMatchObject({ code: 'MISSING_ALLOWED_PATHS', status: 422 });

    const broad = violation(() =>
      applyArchitecturePolicyToPacket(
        parse({ allowedPaths: ['a.ts', 'b.ts', 'c.ts', 'd.ts'] }),
        DEMIURGE,
      ),
    );
    expect(broad).toMatchObject({ code: 'PACKET_TOO_BROAD', status: 422 });
    expect(String(broad.details?.splitHint)).toContain('2 packets');
  });

  it('requires explicit verification criteria, maxTurns <= 10 and deadlineMs <= 180000', () => {
    const noVerify = violation(() =>
      applyArchitecturePolicyToPacket(
        parse({ acceptanceCriteria: undefined, verify: undefined }),
        DEMIURGE,
      ),
    );
    expect(noVerify.code).toBe('VERIFY_REQUIRED');

    const withVerify = parse({ acceptanceCriteria: undefined, verify: 'npx vitest run' });
    expect(applyArchitecturePolicyToPacket(withVerify, DEMIURGE).packet.verify).toBe(
      'npx vitest run',
    );

    expect(
      violation(() => applyArchitecturePolicyToPacket(parse({ maxTurns: 11 }), DEMIURGE)).code,
    ).toBe('MAX_TURNS_EXCEEDED');
    expect(applyArchitecturePolicyToPacket(parse({ maxTurns: 10 }), DEMIURGE).packet.maxTurns).toBe(
      10,
    );

    expect(
      violation(() => applyArchitecturePolicyToPacket(parse({ deadlineMs: 180_001 }), DEMIURGE)).code,
    ).toBe('DEADLINE_EXCEEDED');
    expect(
      applyArchitecturePolicyToPacket(parse({ deadlineMs: 180_000 }), DEMIURGE).packet.deadlineMs,
    ).toBe(180_000);
  });

  it('validates deadlineMs at parse time and keeps read-only offload packets exempt from write gates', () => {
    const bad = parseTaskPacket(rawPacket({ deadlineMs: -5 }));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.issues.map((issue) => issue.code)).toContain('INVALID_DEADLINE_MS');

    const offload = parse({
      tool: 'offload_fast_task',
      allowedPaths: ['src/**'],
      acceptanceCriteria: undefined,
      maxTurns: 30,
      deadlineMs: 999_999,
    });
    const validated = validateTaskPacket(rawPacket({
      tool: 'offload_fast_task',
      allowedPaths: ['src/**'],
      acceptanceCriteria: undefined,
      maxTurns: 30,
      deadlineMs: 999_999,
    }), { architectureState: DEMIURGE });
    expect(validated.tool).toBe('offload_fast_task');
    expect(applyArchitecturePolicyToPacket(offload, DEMIURGE).packet.allowedPaths).toEqual(['src/**']);
  });
});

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
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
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

async function makeDemiurgeRuntime(): Promise<{ runtime: HubRuntime; dataDir: string }> {
  const dataDir = tmp();
  const runtime = await createHubRuntime({ dataDir, cliReady: true, watch: false, env: {} });
  runtimes.push(runtime);
  runtime.store.setArchitectureMode('demiurge');
  return { runtime, dataDir };
}

function okResult(overrides: Record<string, unknown> = {}) {
  return {
    taskId: 'task-demiurge-1',
    text: 'done',
    metaLine: '[subagent_meta: ok]',
    provider: 'deepseek',
    model: 'deepseek-chat',
    spent: '0',
    tokens: { input: 5, output: 3 },
    sessionId: 'sess-1',
    ...overrides,
  } as any;
}

describe('Demiurge HTTP route guards (Ticket 01/05)', () => {
  it('rejects packetless delegate with 422 DEMIURGE_PACKET_REQUIRED while allowing read-only offload', async () => {
    const { runtime, dataDir } = await makeDemiurgeRuntime();
    const delegate = vi.spyOn(runtime.tasks, 'runDelegate').mockResolvedValue(okResult());
    const offload = vi.spyOn(runtime.tasks, 'runOffload').mockResolvedValue(okResult());

    const rejected = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/delegate', {
      prompt: 'edit files',
      cwd: dataDir,
    });
    expect(rejected.status).toBe(422);
    expect(rejected.json.code).toBe('DEMIURGE_PACKET_REQUIRED');
    expect(delegate).not.toHaveBeenCalled();
    expect(runtime.tasks.getDemiurgeMetrics().rejectedTooBroad).toBe(1);

    const readOnly = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/offload', {
      prompt: 'summarize only',
    });
    expect(readOnly.status).toBe(200);
    expect(offload).toHaveBeenCalledTimes(1);
  });

  it('rejects too-broad write packets with 422 PACKET_TOO_BROAD before running a task', async () => {
    const { runtime, dataDir } = await makeDemiurgeRuntime();
    const delegate = vi.spyOn(runtime.tasks, 'runDelegate').mockResolvedValue(okResult());
    const packet = {
      ...rawPacket({ allowedPaths: ['a.ts', 'b.ts', 'c.ts', 'd.ts'] }),
      writeDomain: dataDir,
    };
    const res = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/delegate', { packet });
    expect(res.status).toBe(422);
    expect(res.json.code).toBe('PACKET_TOO_BROAD');
    expect(delegate).not.toHaveBeenCalled();
    expect(runtime.tasks.getDemiurgeMetrics().rejectedTooBroad).toBe(1);
  });

  it('clamps Demiurge packet and legacy returns to <=1500 chars with returnTruncated metadata', async () => {
    const { runtime, dataDir } = await makeDemiurgeRuntime();
    const longText = `HEAD-${'x'.repeat(2400)}-TAIL`;
    const delegate = vi
      .spyOn(runtime.tasks, 'runDelegate')
      .mockResolvedValue(okResult({ text: longText }));
    const offload = vi
      .spyOn(runtime.tasks, 'runOffload')
      .mockResolvedValue(okResult({ text: longText }));
    const packet = { ...rawPacket({ allowNoChanges: true }), writeDomain: dataDir };
    const packetRes = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/delegate', {
      packet,
    });
    expect(packetRes.status).toBe(200);
    expect(packetRes.json.returnTruncated).toBe(true);
    expect(packetRes.json.originalChars).toBe(longText.length);
    expect(packetRes.json.text.length).toBeLessThanOrEqual(1500);
    expect(packetRes.json.text).toContain('truncated');
    expect(delegate).toHaveBeenCalledTimes(1);

    const legacyRes = await hubFetch(runtime.port, runtime.token, 'POST', '/_hub/offload', {
      prompt: 'read only, but long result',
    });
    expect(legacyRes.status).toBe(200);
    expect(legacyRes.json.returnTruncated).toBe(true);
    expect(legacyRes.json.originalChars).toBe(longText.length);
    expect(legacyRes.json.text.length).toBeLessThanOrEqual(1500);
  });

  it('mirrors TaskManager Demiurge counters into telemetry and public snapshots', async () => {
    const { runtime } = await makeDemiurgeRuntime();
    runtime.tasks.recordDemiurgeMetric('rejectedTooBroad');
    runtime.tasks.recordDemiurgeMetric('circuitOpens', 2);
    expect(runtime.telemetry.getSnapshot().demiurgeMetrics).toMatchObject({
      rejectedTooBroad: 1,
      rejectedPathLocked: 0,
      rejectedSaturated: 0,
      stallAborts: 0,
      circuitOpens: 2,
      soloFallbacks: 0,
    });
    expect(runtime.getPublicSnapshot().demiurgeMetrics).toMatchObject({
      rejectedTooBroad: 1,
      circuitOpens: 2,
    });
  });
});
