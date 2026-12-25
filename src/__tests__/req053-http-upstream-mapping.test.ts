/**
 * REQ-053 Micro 07: HTTP route mapping of upstream provider errors.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as http from 'node:http';
import { createHubRuntime, type HubRuntime } from '../hub/index';
import { TaskManagerError } from '../hub/taskManager';
import { ApiAgentError } from '../hub/drivers/apiAgent';
import type { ProviderConfig, ProviderModelSpec, TiersConfigFile } from '../hub/types';

vi.setConfig({ testTimeout: 20000, hookTimeout: 20000 });

const tempDirs: string[] = [];
const runtimes: HubRuntime[] = [];

afterEach(async () => {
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

function model(id: string, contextWindow: number): ProviderModelSpec {
  return { id, context_window: contextWindow };
}

function apiProvider(id: string, contextWindow: number): ProviderConfig {
  return {
    id,
    label: id,
    driver: 'api_agent',
    quota_driver: 'rate_limit',
    api_format: 'openai',
    base_url: `https://${id}.invalid/v1`,
    api_key_ref: `env:${id.toUpperCase()}_KEY`,
    models: [model(`${id}-model`, contextWindow)],
  };
}

async function startRuntime(): Promise<HubRuntime> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-req053-m07-'));
  tempDirs.push(dataDir);
  const hubDir = path.join(dataDir, 'hub');
  fs.mkdirSync(hubDir, { recursive: true });
  const providers = [apiProvider('alpha', 100000)];
  const tiers: TiersConfigFile['tiers'] = {
    alpha_tier: {
      label: 'Alpha Tier',
      chain: ['alpha:alpha-model'],
      fallback_on: ['rate_limit'],
    },
  };
  fs.writeFileSync(
    path.join(hubDir, 'providers.json'),
    JSON.stringify({ version: 1, providers }, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(hubDir, 'tiers.json'),
    JSON.stringify({ version: 1, tiers }, null, 2),
    'utf8',
  );
  const rt = await createHubRuntime({
    dataDir,
    port: 0,
    host: '127.0.0.1',
    cliReady: false,
    watch: false,
    env: { ALPHA_KEY: 'placeholder' } as NodeJS.ProcessEnv,
    loadCustomModels: () => [],
  });
  runtimes.push(rt);
  return rt;
}

function mockRunOffload(rt: HubRuntime, impl: (opts: any) => Promise<any>): void {
  const fn = vi.fn(impl);
  (rt.tasks as unknown as { runOffload: typeof fn }).runOffload = fn as never;
}

function hubRequest(
  port: number,
  token: string,
  pathname: string,
  body: unknown,
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: pathname,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          text += chunk;
        });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : undefined });
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

function requestOffload(rt: HubRuntime): Promise<{ status: number; body: any }> {
  return hubRequest(rt.port, rt.token, '/_hub/offload', {
    prompt: 'hello',
    tier: 'alpha_tier',
  });
}

describe('REQ-053 Micro 07 — HTTP upstream error mapping', () => {
  it('maps TaskManagerError UPSTREAM_HTTP_404 to 502 with structured details', async () => {
    const rt = await startRuntime();
    mockRunOffload(rt, async () => {
      throw new TaskManagerError('UPSTREAM_HTTP_404', 'upstream HTTP 404', {
        status: 502,
        details: {
          upstream_status: 404,
          failed_candidate: 'alpha:m',
          tried_candidates: ['alpha:m'],
          available_providers: ['alpha'],
          failure_kind: 'api/network',
          hint: 'Upstream provider error; do not retry immediately.',
        },
      });
    });

    const res = await requestOffload(rt);
    expect(res.status).toBe(502);
    expect(res.status).not.toBe(404);
    expect(res.body.ok).toBe(false);
    expect(res.body.code).toBe('UPSTREAM_HTTP_404');
    expect(res.body.upstream_status).toBe(404);
    expect(res.body.failure_kind).toBe('api/network');
    expect(res.body.failed_candidate).toBe('alpha:m');
    expect(res.body.tried_candidates).toContain('alpha:m');
    expect(res.body.hint).toBeTruthy();
  });

  it('maps raw ApiAgentError http 404 to 502 / UPSTREAM_HTTP_404', async () => {
    const rt = await startRuntime();
    mockRunOffload(rt, async () => {
      throw new ApiAgentError('http', 'HTTP 404', { status: 404 });
    });

    const res = await requestOffload(rt);
    expect(res.status).toBe(502);
    expect(res.status).not.toBe(404);
    expect(res.body.ok).toBe(false);
    expect(res.body.code).toBe('UPSTREAM_HTTP_404');
    expect(res.body.upstream_status).toBe(404);
    expect(res.body.failure_kind).toBe('api/network');
  });

  it('maps upstream 429 to 503 (never 429)', async () => {
    const rt = await startRuntime();
    mockRunOffload(rt, async () => {
      throw new TaskManagerError('UPSTREAM_HTTP_429', 'rate limited', {
        status: 429,
        details: { upstream_status: 429, failure_kind: 'api/network' },
      });
    });

    const res = await requestOffload(rt);
    expect(res.status).toBe(503);
    expect(res.status).not.toBe(429);
    expect(res.body.ok).toBe(false);
    expect(res.body.code).toBe('UPSTREAM_HTTP_429');
    expect(res.body.upstream_status).toBe(429);
    expect(res.body.failure_kind).toBe('api/network');

    mockRunOffload(rt, async () => {
      throw new ApiAgentError('rate_limit', 'too many requests', { status: 429 });
    });
    const rawRes = await requestOffload(rt);
    expect(rawRes.status).toBe(503);
    expect(rawRes.status).not.toBe(429);
    expect(rawRes.body.failure_kind).toBe('api/network');
  });

  it('does not regress terminal MAX_TURNS_EXCEEDED (422)', async () => {
    const rt = await startRuntime();
    mockRunOffload(rt, async () => {
      throw new TaskManagerError('MAX_TURNS_EXCEEDED', 'Max turns (12) exceeded', {
        status: 422,
        details: { failure_kind: 'max_turns', tried_candidates: ['x:m'] },
      });
    });

    const res = await requestOffload(rt);
    expect(res.status).toBe(422);
    expect(res.body.ok).toBe(false);
    expect(res.body.code).toBe('MAX_TURNS_EXCEEDED');
  });
});
