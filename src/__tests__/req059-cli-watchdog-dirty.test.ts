/**
 * REQ-059 — Qoder/Trae CLI stall-watchdog progress hook, WorkBuddy missing-node.exe
 * ENOENT fallback to process.execPath + ELECTRON_RUN_AS_NODE=1, and real disk
 * dirty-write detection on STALL_TIMEOUT.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import type * as cp from 'node:child_process';

import {
  runQoderTraeCliTask,
  type QoderTraeCliResult,
  type QoderTraeCliTaskOptions,
} from '../hub/drivers/qoderTraeCli';
import {
  runCliSubagentTask,
  unwrapWindowsCmdShim,
} from '../hub/drivers/cliSubagent';
import { HubStateStore } from '../hub/stateStore';
import { QuotaManager } from '../hub/quota';
import { TaskManager } from '../hub/taskManager';
import { PathWriteLock } from '../hub/workspaceLock';
import type { ProviderConfig } from '../hub/types';

vi.setConfig({ testTimeout: 20000, hookTimeout: 20000 });

const tempDirs: string[] = [];

function makeTempDir(prefix = 'req059-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup errors */
    }
  }
  vi.restoreAllMocks();
});

interface FakeChildProcess extends EventEmitter {
  pid: number;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
}

function createFakeChild(pid = 6100): FakeChildProcess {
  const child = new EventEmitter() as FakeChildProcess;
  child.pid = pid;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  return child;
}

describe('REQ-059 — Qoder/Trae CLI onProgress & stall watchdog reset', () => {
  it('runQoderTraeCliTask invokes onProgress on both stdout and stderr chunks', async () => {
    const root = makeTempDir('req059-qt-');
    const stubScript = path.join(root, process.platform === 'win32' ? 'fake-qoder-progress.cmd' : 'fake-qoder-progress.sh');
    const nodeCode =
      'process.stderr.write("working...\\n");' +
      'setTimeout(()=>{process.stdout.write(JSON.stringify({result:"ok-progress",session_id:"s-prog",usage:{input_tokens:3,output_tokens:4}})+"\\n");},30);';
    if (process.platform === 'win32') {
      fs.writeFileSync(stubScript, `@echo off\r\n"${process.execPath}" -e "${nodeCode.replace(/"/g, '\\"')}"\r\n`, 'utf8');
    } else {
      fs.writeFileSync(stubScript, `#!/bin/sh\n"${process.execPath}" -e '${nodeCode}'\n`, { mode: 0o755 });
    }

    const events: Array<{ bytes?: number; stream?: 'stdout' | 'stderr' }> = [];
    const res = await runQoderTraeCliTask({
      providerId: 'qoder-cn',
      prompt: 'ping',
      mode: 'offload',
      binaryOverride: stubScript,
      cwd: root,
      onProgress: (info) => {
        if (info) events.push(info);
      },
    });

    expect(res.text).toBe('ok-progress');
    expect(events.some((e) => e.stream === 'stderr' && (e.bytes ?? 0) > 0)).toBe(true);
    expect(events.some((e) => e.stream === 'stdout' && (e.bytes ?? 0) > 0)).toBe(true);
  });

  it('TaskManager wires onProgress for qoder-cn so active output resets STALL_TIMEOUT', async () => {
    const dataDir = makeTempDir('req059-qt-tm-');
    const hubDir = path.join(dataDir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    const providers: ProviderConfig[] = [
      {
        id: 'qoder-cn',
        label: 'Qoder CN',
        driver: 'cli_subagent',
        quota_driver: 'oauth_credits',
        models: [{ id: 'qoder-default', context_window: 200000 }],
      },
    ];
    fs.writeFileSync(path.join(hubDir, 'providers.json'), JSON.stringify({ version: 1, providers }), 'utf8');
    fs.writeFileSync(
      path.join(hubDir, 'tiers.json'),
      JSON.stringify({
        version: 1,
        tiers: {
          standard: {
            label: 'standard',
            chain: ['qoder-cn:qoder-default'],
            fallback_on: ['error'],
            timeout_ms: 45_000,
          },
        },
      }),
      'utf8',
    );
    const store = new HubStateStore({ dataDir, watch: false, cliReady: true, env: {} });
    store.setArchitectureMode('demiurge');
    const quota = new QuotaManager({ store, hubDir });

    const runQoderTraeTask = vi.fn(async (opts: QoderTraeCliTaskOptions): Promise<QoderTraeCliResult> => {
      // Total duration ~300ms > stallTimeoutMs (140ms), but periodic onProgress resets watchdog.
      for (let i = 0; i < 5; i += 1) {
        await new Promise((r) => setTimeout(r, 60));
        if (opts.signal?.aborted) throw new Error('aborted');
        opts.onProgress?.({ bytes: 32, stream: 'stdout' });
      }
      return {
        text: 'qoder-progressed-ok',
        sessionId: 'q-sess-1',
        model: 'qoder-default',
        tokens: { input: 10, output: 20, total: 30 },
        latencyMs: 300,
        family: 'qoder',
        exitCode: 0,
      };
    });

    const tasks = new TaskManager({
      store,
      quota,
      hubDir,
      cliReady: true,
      runQoderTraeTask: runQoderTraeTask as any,
    });

    const result = await tasks.runDelegate({
      prompt: 'long running qoder task',
      tier: 'standard',
      engine: 'qoder-cn',
      stallTimeoutMs: 140,
      deadlineMs: 5000,
    });

    expect(result.text).toBe('qoder-progressed-ok');
    expect(runQoderTraeTask).toHaveBeenCalledTimes(1);
    expect(tasks.getDemiurgeMetrics().stallAborts).toBe(0);
  });
});

describe('REQ-059 — TaskManager real disk dirty-write detection on STALL_TIMEOUT', () => {
  function seedHangingApiTaskManager(onFetchStart: () => void) {
    const dataDir = makeTempDir('req059-dirty-');
    const hubDir = path.join(dataDir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    const providers: ProviderConfig[] = [
      {
        id: 'mockapi',
        label: 'Mock API',
        driver: 'api_agent',
        quota_driver: 'balance_api',
        api_format: 'openai_chat',
        base_url: 'https://api.mock.test/v1',
        api_key_ref: 'env:TEST_MOCK_KEY',
        models: [{ id: 'mock-model', label: 'Mock Model', is_free: true }],
      },
    ];
    fs.writeFileSync(path.join(hubDir, 'providers.json'), JSON.stringify({ version: 1, providers }), 'utf8');
    fs.writeFileSync(
      path.join(hubDir, 'tiers.json'),
      JSON.stringify({
        version: 1,
        tiers: {
          standard: {
            label: 'standard',
            chain: ['mockapi:mock-model'],
            fallback_on: ['rate_limit', 'quota', 'error', 'timeout', 'context'],
          },
        },
      }),
      'utf8',
    );
    const env = { TEST_MOCK_KEY: 'sk-test-key' } as NodeJS.ProcessEnv;
    const store = new HubStateStore({ dataDir, watch: false, cliReady: true, env });
    store.setArchitectureMode('demiurge');
    const quota = new QuotaManager({ store, hubDir });
    const fetchMock = vi.fn((_url: any, init: any) => {
      onFetchStart();
      return new Promise((_resolve, reject) => {
        const signal = init?.signal as AbortSignal | undefined;
        const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (signal?.aborted) {
          abort();
          return;
        }
        signal?.addEventListener('abort', abort, { once: true });
      });
    }) as unknown as typeof fetch;

    const tasks = new TaskManager({
      store,
      quota,
      hubDir,
      cliReady: true,
      fetch: fetchMock,
      pathLock: new PathWriteLock(),
      resolveDeps: { env },
    });
    return { tasks, dataDir };
  }

  it('detects real partial file edits on disk during STALL_TIMEOUT and populates actualChangedPaths/actualDiffHash', async () => {
    let targetFile = '';
    const { tasks, dataDir } = seedHangingApiTaskManager(() => {
      // Simulate a partial write to disk before the stall watchdog fires
      fs.writeFileSync(targetFile, 'export const v = 2; // partial edit\n', 'utf8');
    });
    const srcDir = path.join(dataDir, 'src');
    fs.mkdirSync(srcDir, { recursive: true });
    targetFile = path.join(srcDir, 'a.ts');
    const untouchedFile = path.join(srcDir, 'b.ts');
    fs.writeFileSync(targetFile, 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(untouchedFile, 'export const b = 1;\n', 'utf8');

    let caught: any;
    try {
      await tasks.runDelegate({
        prompt: 'edit a.ts',
        tier: 'standard',
        cwd: dataDir,
        allowedPaths: ['src/a.ts', 'src/b.ts'],
        stallTimeoutMs: 100,
        deadlineMs: 5000,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeDefined();
    expect(caught.code).toBe('STALL_TIMEOUT');
    expect(caught.status).toBe(504);

    const expectedFileHash = createHash('sha256')
      .update('export const v = 2; // partial edit\n', 'utf8')
      .digest('hex');
    const expectedDiffHash = createHash('sha256')
      .update(`src/a.ts:${expectedFileHash}`, 'utf8')
      .digest('hex');

    expect(caught.details.actualChangedPaths).toEqual(['src/a.ts']);
    expect(caught.details.actualDiffHash).toBe(expectedDiffHash);
    expect(caught.details.partialWriteState).toBe('dirty_modified');
    expect(caught.details.dirtyPaths).toEqual(['src/a.ts']);
  });

  it('reports actualChangedPaths: [], actualDiffHash: "", and partialWriteState: "clean" when no files changed', async () => {
    const { tasks, dataDir } = seedHangingApiTaskManager(() => {
      /* no disk edits */
    });
    const srcDir = path.join(dataDir, 'src');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'clean.ts'), 'export const clean = true;\n', 'utf8');

    let caught: any;
    try {
      await tasks.runDelegate({
        prompt: 'inspect clean.ts',
        tier: 'standard',
        cwd: dataDir,
        allowedPaths: ['src/clean.ts'],
        stallTimeoutMs: 100,
        deadlineMs: 5000,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeDefined();
    expect(caught.code).toBe('STALL_TIMEOUT');
    expect(caught.details.actualChangedPaths).toEqual([]);
    expect(caught.details.actualDiffHash).toBe('');
    expect(caught.details.partialWriteState).toBe('clean');
    expect(caught.details.dirtyPaths).toEqual(['src/clean.ts']);
  });
});

describe('REQ-059 — cliSubagent missing node.exe fallback to process.execPath + ELECTRON_RUN_AS_NODE=1', () => {
  it('falls back before spawn when nodePath is a non-existent absolute path', async () => {
    const child = createFakeChild(6101);
    let capturedCmd = '';
    let capturedEnv: NodeJS.ProcessEnv | undefined;

    const spawnImpl = ((cmd: string, _args: string[], opts: cp.SpawnOptions) => {
      capturedCmd = cmd;
      capturedEnv = opts?.env;
      queueMicrotask(() => {
        child.stdout.write(
          JSON.stringify({
            type: 'result',
            session_id: 'wb-fallback-1',
            result: 'fallback-ok',
            usage: { input_tokens: 10, output_tokens: 5, credits_used: 0 },
          }) + '\n',
        );
        child.stdout.end();
        child.emit('close', 0);
      });
      return child as unknown as cp.ChildProcess;
    }) as unknown as typeof cp.spawn;

    const missingNode = 'C:\\Program Files\\nodejs\\definitely-missing-node.exe';
    const result = await runCliSubagentTask({
      prompt: 'hello',
      binary: {
        available: true,
        command: 'C:\\npm\\codebuddy.cmd',
        entryJs: 'C:\\npm\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy.js',
        nodePath: missingNode,
        source: 'path',
      },
      existsSync: (p) => String(p) !== missingNode,
      spawnImpl,
    });

    expect(capturedCmd).toBe(process.execPath);
    expect(capturedEnv?.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(result.text).toBe('fallback-ok');
  });

  it('retries with process.execPath + ELECTRON_RUN_AS_NODE=1 if spawn emits ENOENT on resolved nodePath', async () => {
    const calls: Array<{ cmd: string; env?: NodeJS.ProcessEnv }> = [];
    const spawnImpl = ((cmd: string, _args: string[], opts: cp.SpawnOptions) => {
      calls.push({ cmd, env: opts?.env });
      const child = createFakeChild(6102 + calls.length);
      if (calls.length === 1) {
        queueMicrotask(() => {
          child.emit('error', Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: 'ENOENT' }));
        });
      } else {
        queueMicrotask(() => {
          child.stdout.write(
            JSON.stringify({
              type: 'result',
              session_id: 'wb-fallback-2',
              result: 'retried-ok',
              usage: { input_tokens: 12, output_tokens: 6, credits_used: 0 },
            }) + '\n',
          );
          child.stdout.end();
          child.emit('close', 0);
        });
      }
      return child as unknown as cp.ChildProcess;
    }) as unknown as typeof cp.spawn;

    const staleNode = 'C:\\StaleNodeInstall\\nodejs\\node.exe';
    const result = await runCliSubagentTask({
      prompt: 'hello retry',
      binary: {
        available: true,
        command: 'C:\\npm\\codebuddy.cmd',
        entryJs: 'C:\\npm\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy.js',
        nodePath: staleNode,
        source: 'path',
      },
      // Simulate existsSync returning true even though spawn later fails with ENOENT
      existsSync: () => true,
      spawnImpl,
    });

    expect(calls).toHaveLength(2);
    expect(calls[0].cmd).toBe(staleNode);
    expect(calls[1].cmd).toBe(process.execPath);
    expect(calls[1].env?.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(result.text).toBe('retried-ok');
  });

  it('unwrapWindowsCmdShim falls back to process.execPath with ELECTRON_RUN_AS_NODE=1 when node.exe is absent', () => {
    const cmdPath = 'C:\\npm\\codebuddy.cmd';
    const entryJs = path.resolve('C:\\npm', 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy.js');
    const files = new Map<string, string>([
      [cmdPath, '"%_prog%" "%dp0%\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy.js" %*'],
      [entryJs, 'console.log("hi");'],
    ]);
    const unwrapped = unwrapWindowsCmdShim(cmdPath, {
      platform: 'win32',
      env: { PATH: 'C:\\Program Files\\nodejs' },
      existsSync: ((p: fs.PathLike) => files.has(String(p))) as typeof fs.existsSync,
      readFileSync: ((p: fs.PathOrFileDescriptor) => files.get(String(p)) ?? '') as typeof fs.readFileSync,
      execPath: 'C:\\App\\Antigravity.exe',
      isElectron: true,
    });

    expect(unwrapped).toEqual({
      entryJs,
      nodePath: 'C:\\App\\Antigravity.exe',
      spawnEnv: { ELECTRON_RUN_AS_NODE: '1' },
    });
  });
});
