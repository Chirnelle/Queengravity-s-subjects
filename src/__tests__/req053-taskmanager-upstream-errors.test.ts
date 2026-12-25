/**
 * REQ-053 Micro 06 — TaskManager upstream error classification tests.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHubRuntime, type HubRuntime } from '../hub/index';
import { TaskManagerError } from '../hub/taskManager';
import { CliSubagentError } from '../hub/drivers/cliSubagent';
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

function wbProvider(id: 'workbuddy-cn' | 'workbuddy-intl'): ProviderConfig {
  return {
    id,
    label: id,
    driver: 'cli_subagent',
    quota_driver: 'oauth_credits',
    cli_command: 'workbuddy',
    workbuddySource: id === 'workbuddy-intl' ? 'intl' : 'cn',
    models: [model('workbuddy-default', 200000), model('Fast', 128000)],
  };
}

async function startRuntime(options: {
  providers: ProviderConfig[];
  tiers: TiersConfigFile['tiers'];
  cliReady?: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<HubRuntime> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-req053-upstream-'));
  tempDirs.push(dataDir);
  const hubDir = path.join(dataDir, 'hub');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.writeFileSync(
    path.join(hubDir, 'providers.json'),
    JSON.stringify({ version: 1, providers: options.providers }, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(hubDir, 'tiers.json'),
    JSON.stringify({ version: 1, tiers: options.tiers }, null, 2),
    'utf8',
  );
  const rt = await createHubRuntime({
    dataDir,
    port: 0,
    host: '127.0.0.1',
    cliReady: options.cliReady === true,
    watch: false,
    env: options.env ?? ({} as NodeJS.ProcessEnv),
    loadCustomModels: () => [],
  });
  runtimes.push(rt);
  if (options.cliReady) {
    rt.store.setWorkbuddyConfig({ enabled: true, loggedIn: true }, 'workbuddy-cn');
    rt.store.setWorkbuddyConfig({ enabled: true, loggedIn: true }, 'workbuddy-intl');
  }
  return rt;
}

function mockRunCli(
  rt: HubRuntime,
  impl: (opts: any) => Promise<any>,
): ReturnType<typeof vi.fn> {
  const fn = vi.fn(impl);
  (rt.tasks as unknown as { runCliTask: typeof fn }).runCliTask = fn as never;
  return fn;
}

function mockFetch(
  rt: HubRuntime,
  impl: (url: string, init: RequestInit) => Promise<Response>,
): ReturnType<typeof vi.fn> {
  const fn = vi.fn(impl);
  (rt.tasks as unknown as { fetchImpl?: unknown }).fetchImpl = fn;
  return fn;
}

describe('REQ-053 — TaskManager upstream error classification', () => {
  it('classifies API 404 as UPSTREAM_HTTP_404 with 502 structured details', async () => {
    const rt = await startRuntime({
      providers: [apiProvider('alpha', 100000)],
      tiers: {
        api_404: {
          label: 'API 404',
          chain: ['alpha:alpha-model'],
          fallback_on: ['error'],
        },
      },
      env: { ALPHA_KEY: 'sk-alpha' } as NodeJS.ProcessEnv,
    });
    const fetchImpl = mockFetch(rt, async () => new Response('not found', { status: 404 }));

    const error = await rt.tasks
      .runDelegate({ prompt: 'hello', tier: 'api_404' })
      .catch((e) => e);

    expect(error).toBeInstanceOf(TaskManagerError);
    expect(error.code).toBe('UPSTREAM_HTTP_404');
    expect(error.status).toBe(502);
    expect(error.details.upstream_status).toBe(404);
    expect(error.details.failure_kind).toBe('api/network');
    expect(error.details.failed_candidate).toBe('alpha:alpha-model');
    expect(error.details.tried_candidates).toContain(error.details.failed_candidate);
    expect(typeof error.details.hint).toBe('string');
    expect(error.details.hint.length).toBeGreaterThan(0);
    if (error.details.available_providers !== undefined) {
      expect(Array.isArray(error.details.available_providers)).toBe(true);
    }
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('classifies CLI_FAILED as 502 api/network when not terminal', async () => {
    const rt = await startRuntime({
      providers: [wbProvider('workbuddy-cn')],
      tiers: {
        cli_fail: {
          label: 'CLI Fail',
          chain: ['workbuddy-cn:Fast'],
          fallback_on: ['error'],
        },
      },
      cliReady: true,
    });
    const runCliTask = mockRunCli(rt, async () => {
      throw new CliSubagentError('CLI_FAILED', 'CLI reported an error');
    });

    const error = await rt.tasks
      .runDelegate({ prompt: 'hello', tier: 'cli_fail' })
      .catch((e) => e);

    expect(error).toBeInstanceOf(TaskManagerError);
    expect(error.code).toBe('CLI_FAILED');
    expect(error.status).toBe(502);
    expect(error.details.failure_kind).toBe('api/network');
    expect(error.details.failed_candidate).toBe('workbuddy-cn:Fast');
    expect(runCliTask).toHaveBeenCalledTimes(1);
  });

  it('keeps terminal MAX_TURNS_EXCEEDED at 422 max_turns', async () => {
    const rt = await startRuntime({
      providers: [wbProvider('workbuddy-cn'), wbProvider('workbuddy-intl')],
      tiers: {
        wb_chain: {
          label: 'WorkBuddy Chain',
          chain: ['workbuddy-cn:Fast', 'workbuddy-intl:Fast'],
          fallback_on: ['rate_limit', 'quota', 'error', 'timeout', 'context'],
        },
      },
      cliReady: true,
    });
    const runCliTask = mockRunCli(rt, async () => {
      throw new CliSubagentError('CLI_FAILED', 'Max turns (12) exceeded');
    });

    const error = await rt.tasks
      .runDelegate({ prompt: 'heavy work', tier: 'wb_chain' })
      .catch((e) => e);

    expect(error).toBeInstanceOf(TaskManagerError);
    expect(error.code).toBe('MAX_TURNS_EXCEEDED');
    expect(error.status).toBe(422);
    expect(error.details.failure_kind).toBe('max_turns');
    expect(runCliTask).toHaveBeenCalledTimes(1);
  });
});
