/**
 * Project verification: the Hub runs the user's command before work counts as done.
 * Commands here are small Node programs, so the tests run on every platform.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHubRuntime } from '../hub/index';
import type { HubStateStore } from '../hub/stateStore';
import { createOrchestratorService } from '../hub/orchestrator/adapters';
import { FileBlackboardStore, type DagTaskNode, type WorkerSlot } from '../hub/orchestrator';
import { buildRunWaitResult } from '../hub/orchestrator/manifest';
import {
  ProjectVerifier,
  VERIFY_CONFIG_FILE,
  blameTasks,
  commandMissing,
  filesDecidingChecks,
  loadVerifyProjects,
  runVerifyCommand,
  saveVerifyProject,
  type VerificationRun,
} from '../hub/verify';

vi.setConfig({ testTimeout: 20000, hookTimeout: 20000 });

const ROOT = path.resolve(__dirname, '..', '..');
const tempDirs: string[] = [];
function tmp(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-verify-')));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

function write(root: string, rel: string, content: string): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

/** A command that runs `source` with Node; the script lives outside the project. */
function nodeCommand(source: string): string {
  const file = path.join(tmp(), 'check.cjs');
  fs.writeFileSync(file, source, 'utf8');
  return `"${process.execPath}" "${file}"`;
}

const project = (root: string, source: string, timeoutSec = 15) => ({ root, command: nodeCommand(source), timeoutSec });

describe('configuration', () => {
  it('stores, replaces and removes one command per project', () => {
    const hubDir = path.join(tmp(), 'hub');
    const a = tmp();
    const b = tmp();
    expect(loadVerifyProjects(hubDir)).toEqual([]);
    saveVerifyProject(hubDir, a, { command: 'npm test' });
    saveVerifyProject(hubDir, b, { command: 'make check', timeoutSec: 60 });
    saveVerifyProject(hubDir, a, { command: 'npm run ci' });
    expect(loadVerifyProjects(hubDir)).toEqual([
      { root: b, command: 'make check', timeoutSec: 60 },
      { root: a, command: 'npm run ci', timeoutSec: 300 },
    ]);
    saveVerifyProject(hubDir, b, null);
    expect(loadVerifyProjects(hubDir).map((item) => item.root)).toEqual([a]);
    expect(() => saveVerifyProject(hubDir, a, { command: ' ' })).toThrow(/command/);
    expect(() => saveVerifyProject(hubDir, a, { command: 'x', timeoutSec: 0 })).toThrow(/timeoutSec/);
  });

  it('never treats an unreadable file as "nothing to verify", nor overwrites it', async () => {
    const hubDir = tmp();
    const file = path.join(hubDir, VERIFY_CONFIG_FILE);
    fs.writeFileSync(file, '{ "projects": { oops', 'utf8');
    const verifier = new ProjectVerifier(hubDir);
    expect(verifier.watches(tmp())).toBe(true);
    expect((await verifier.verify([tmp()]))?.result).toMatchObject({ status: 'error', message: expect.stringContaining('nothing was verified') });
    expect(() => saveVerifyProject(hubDir, tmp(), { command: 'x' })).toThrow();
    expect(fs.readFileSync(file, 'utf8')).toContain('oops');
  });

  it('uses the innermost project and ignores folders that only share a name prefix', async () => {
    const hubDir = tmp();
    const outer = tmp();
    const inner = path.join(outer, 'packages', 'app');
    fs.mkdirSync(inner, { recursive: true });
    saveVerifyProject(hubDir, outer, { command: nodeCommand('process.exit(0)') });
    saveVerifyProject(hubDir, inner, { command: nodeCommand('process.exit(3)') });
    const verifier = new ProjectVerifier(hubDir);
    expect((await verifier.verify([path.join(inner, 'src', 'not-there-yet.ts')]))?.result).toMatchObject({ status: 'failed', project: inner });
    expect((await verifier.verify([path.join(outer, 'README.md')]))?.result).toMatchObject({ status: 'passed', project: outer });
    expect(await verifier.verify([`${outer}-other`])).toBeNull();
    expect(verifier.watches(`${outer}-other`)).toBe(false);
  });

  it('ignores a verify.json that a repository ships', async () => {
    const root = tmp();
    write(root, VERIFY_CONFIG_FILE, JSON.stringify({ version: 1, projects: { [root]: { command: 'exit 0' } } }));
    expect(await new ProjectVerifier(tmp()).verify([root])).toBeNull();
  });
});

describe('running the command', () => {
  it('runs in the project folder, reports the exit code and redacts secrets', async () => {
    const root = tmp();
    const ok = await runVerifyCommand(project(root, `if (process.cwd() !== ${JSON.stringify(root)} || process.env.CI !== '1') process.exit(9)`));
    expect(ok.result).toMatchObject({ status: 'passed', exitCode: 0 });
    expect(ok.result.output).toBeUndefined();

    const bad = await runVerifyCommand(project(root, `
      console.error('\\u001b[31mred\\u001b[0m start');
      console.error('x'.repeat(9000));
      console.error('token sk-abcdefghijklmnop1234 END');
      process.exitCode = 4;`));
    expect(bad.result).toMatchObject({ status: 'failed', exitCode: 4 });
    expect(bad.result.output).toMatch(/^red start/);
    expect(bad.result.output).toMatch(/\[REDACTED\] END$/);
    expect(bad.result.output!.length).toBeLessThan(4200);
    expect(bad.log).not.toContain('sk-abcdefgh');
  });

  it('supports shell syntax such as &&', async () => {
    const root = tmp();
    const command = `${nodeCommand('process.exit(0)')} && ${nodeCommand('process.exit(5)')}`;
    expect((await runVerifyCommand({ root, command, timeoutSec: 15 })).result).toMatchObject({ status: 'failed', exitCode: 5 });
  });

  it('stops a hanging command together with the processes it started', async () => {
    const root = tmp();
    const child = `setInterval(() => require('fs').appendFileSync(${JSON.stringify(path.join(root, 'beat'))}, '.'), 40)`;
    const run = await runVerifyCommand(project(root, `
      require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { stdio: 'inherit' });
      setInterval(() => {}, 1000);`, 1));
    expect(run.result).toMatchObject({ status: 'timeout', message: expect.stringContaining('1 s') });
    const size = () => fs.statSync(path.join(root, 'beat')).size;
    const before = size();
    expect(before).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(size()).toBe(before);
  });

  it('does not wait for a background process that keeps the output open', async () => {
    const started = Date.now();
    const run = await runVerifyCommand(project(tmp(), `
      require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], { stdio: 'inherit' }).unref();
      process.exit(0);`));
    expect(run.result.status).toBe('passed');
    expect(Date.now() - started).toBeLessThan(6000);
  });

  it('can be canceled', async () => {
    const controller = new AbortController();
    const pending = runVerifyCommand(project(tmp(), 'setInterval(() => {}, 1000)'), controller.signal);
    setTimeout(() => controller.abort(), 100);
    expect((await pending).result).toMatchObject({ status: 'error', message: expect.stringContaining('canceled') });
  });

  it('separates "cannot run" from "the code is wrong"', async () => {
    const run = await runVerifyCommand({ root: tmp(), command: 'no-such-program-here', timeoutSec: 15 });
    expect(run.result.status).toBe('error');
    expect(await runVerifyCommand({ root: path.join(tmp(), 'gone'), command: 'exit 0', timeoutSec: 15 })).toMatchObject({ result: { status: 'error' } });
    expect(commandMissing(1, "'foo' is not recognized as an internal or external command,", 'win32')).toBe(true);
    expect(commandMissing(1, "'foo' 不是内部或外部命令，也不是可运行的程序", 'win32')).toBe(true);
    expect(commandMissing(1, 'AssertionError', 'win32')).toBe(false);
  });

  it('decodes the code page of a Chinese Windows', async () => {
    // "测试" in GBK
    const run = await runVerifyCommand(project(tmp(), 'process.stdout.write(Buffer.from([0xb2, 0xe2, 0xca, 0xd4])); process.exitCode = 1;'));
    expect(run.result.output).toBe('测试');
  });

  it('runs one verification at a time per project', async () => {
    const hubDir = tmp();
    const root = tmp();
    saveVerifyProject(hubDir, root, {
      command: nodeCommand(`
        const fs = require('fs');
        if (fs.existsSync('busy')) process.exit(1);
        fs.writeFileSync('busy', '');
        setTimeout(() => fs.rmSync('busy'), 200);`),
    });
    const runs = await Promise.all([1, 2, 3].map(() => new ProjectVerifier(hubDir).verify([root])));
    expect(runs.map((run) => run?.result.status)).toEqual(['passed', 'passed', 'passed']);
  });
});

describe('blaming tasks', () => {
  const failed = (log: string): VerificationRun => ({
    log,
    result: { status: 'failed', command: 'npm test', project: '/p', durationMs: 1, message: 'exit 1' },
  });
  const tasks = [
    { taskId: 'price', files: ['/p/src/price.ts'] },
    { taskId: 'cart', files: ['/p/src/cart.ts', '/p/src/cart.test.ts'] },
  ];

  it('goes by the files named in the output', () => {
    expect(blameTasks(failed('src/price.ts(3,1): error TS2304'), tasks)).toEqual(['price']);
    expect(blameTasks(failed('at f (/p/src/cart.ts:3:1)\nat g (file:///p/src/price.ts:1:1)'), tasks)).toEqual(['price', 'cart']);
    expect(blameTasks(failed('FAIL src\\cart.test.ts'), tasks)).toEqual(['cart']);
    expect(blameTasks(failed('FAIL tests/price.test.ts > adds'), tasks)).toEqual(['price']);
  });

  it('blames nobody when unsure, instead of rewriting good code', () => {
    expect(blameTasks(failed('Segmentation fault'), tasks)).toEqual([]);
    expect(blameTasks(failed('other/src/price.ts:1 and src/price.tsx and my-src/price.ts'), tasks)).toEqual([]);
    expect(blameTasks({ ...failed('src/price.ts'), result: { ...failed('').result, status: 'timeout' } }, tasks)).toEqual([]);
    expect(blameTasks(failed('Segmentation fault'), [tasks[0]])).toEqual(['price']);
  });

  it('recognises files that decide what is checked', () => {
    expect(filesDecidingChecks([
      'src/price.ts', 'src/price.test.ts', 'tests/helper.py', 'package.json', 'a/tsconfig.build.json',
      'vitest.config.mts', 'src\\__tests__\\x.ts', 'src/contest.ts', 'src/latest/index.ts', 'pkg/price_test.go',
    ])).toEqual([
      'src/price.test.ts', 'tests/helper.py', 'package.json', 'a/tsconfig.build.json',
      'vitest.config.mts', 'src\\__tests__\\x.ts', 'pkg/price_test.go',
    ]);
  });
});

// ───────────────────────────── multi-task runs ─────────────────────────────

const report = (status: string): string => `<subagent_report>${JSON.stringify({ status, summary: `${status} summary` })}</subagent_report>`;

function makeTask(id: string, root: string, overrides: Partial<DagTaskNode> = {}): DagTaskNode {
  return {
    taskId: id,
    title: `Task ${id}`,
    objective: `Complete objective ${id}`,
    dependsOn: [],
    tier: 'tier_standard',
    mode: 'batch_idempotent',
    writeDomain: root,
    allowedPaths: [`${id}.txt`],
    inputUris: [],
    outputUri: `out/${id}.md`,
    acceptanceCriteria: ['verified'],
    ...overrides,
  };
}

/** Passes once every `<task>.txt` contains "good"; names the files that do not. */
const CHECK_TEXTS = `
  const fs = require('fs');
  const bad = fs.readdirSync('.').filter((f) => f.endsWith('.txt') && !fs.readFileSync(f, 'utf8').includes('good'));
  for (const f of bad) console.error('./' + f + ':1:1 error: not good');
  fs.appendFileSync(process.env.VERIFY_COUNT || 'runs.log', 'x');
  process.exitCode = bad.length ? 1 : 0;`;

function setup(behave: (taskId: string, attempt: number, prompt: string, root: string) => string | null, command: string | null) {
  const hubDir = tmp();
  const root = tmp();
  if (command) saveVerifyProject(hubDir, root, { command, timeoutSec: 10 });
  const prompts: Array<{ taskId: string; prompt: string }> = [];
  const run = async (request: { prompt: string }) => {
    const taskId = /^Task ID: (.+)$/m.exec(request.prompt)?.[1] ?? '';
    prompts.push({ taskId, prompt: request.prompt });
    const content = behave(taskId, prompts.filter((item) => item.taskId === taskId).length, request.prompt, root);
    if (content !== null) write(root, `${taskId}.txt`, content);
    return { taskId: 'bridge', metaLine: '', provider: 'p', model: 'm', spent: '$0', tokens: { input: 1, output: 1 }, sessionId: 's', text: `ok\n${report('completed')}` };
  };
  const state = {
    version: 1,
    routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
    providerSettings: {}, cooldowns: {}, quotas: {}, tasks: [], subagentOverrides: {}, disabledProviders: [],
    providerPriority: { enabled: false, order: [] },
    architecture: { mode: 'orchestrator' },
    peerReview: { enabled: false },
  };
  const worker: WorkerSlot = {
    workerId: 'w1', providerId: 'prov', accountKey: 'default', tier: 'tier_standard',
    maxConcurrency: 4, inFlight: 0, state: 'IDLE', routable: true,
  };
  const service = createOrchestratorService({
    store: {
      getState: () => state,
      getEffectiveState: () => state,
      getConfigs: () => ({ providers: { version: 1, providers: [] }, tiers: { version: 1, tiers: {} } }),
      getVisibleProviders: () => [],
    } as unknown as HubStateStore,
    tasks: { runOffload: run, runDelegate: run } as never,
    hubDir,
    orchestratorStore: new FileBlackboardStore(path.join(hubDir, 'orchestrator')),
    workerSlots: [worker],
    longPollMaxMs: 15000,
    longPollDefaultMs: 15000,
  } as never);
  const start = async (tasks: DagTaskNode[]) => {
    const { runId } = await service.createRun({ goal: 'g', tasks });
    return { runId, result: await service.waitForRun(runId, { timeoutMs: 15000 }) };
  };
  const verifications = () => (fs.existsSync(path.join(root, 'runs.log')) ? fs.readFileSync(path.join(root, 'runs.log'), 'utf8').length : 0);
  return { hubDir, root, prompts, service, start, verifications };
}

describe('multi-task runs', () => {
  it('verifies once after the last write task and only then reports ALL_DONE', async () => {
    const env = setup(() => 'good', nodeCommand(CHECK_TEXTS));
    const { result } = await env.start([makeTask('a', env.root), makeTask('b', env.root, { dependsOn: ['a'] })]);
    expect(result.outcome).toBe('ALL_DONE');
    expect(result.verification).toMatchObject({ status: 'passed', rounds: 1, exitCode: 0 });
    expect(env.verifications()).toBe(1);
  });

  it('sends only the task named in the output back, with the output, and accepts the repair', async () => {
    const env = setup((id, attempt) => (id === 'b' && attempt === 1 ? 'broken' : 'good'), nodeCommand(CHECK_TEXTS));
    const { result } = await env.start([makeTask('a', env.root), makeTask('b', env.root)]);
    expect(result.outcome).toBe('ALL_DONE');
    expect(result.verification).toMatchObject({ status: 'passed', rounds: 2 });
    expect(env.prompts.map((item) => item.taskId).sort()).toEqual(['a', 'b', 'b']);
    expect(env.prompts.at(-1)!.prompt).toContain('b.txt:1:1 error: not good');
    expect(env.prompts.at(-1)!.prompt).toContain('Never weaken, skip or delete a check');
    expect(result.stats).toMatchObject({ total: 2, done: 2, escalated: 0 });
  });

  it('gives up after two repairs and never calls the run done', async () => {
    const env = setup(() => 'broken', nodeCommand(CHECK_TEXTS));
    const { runId, result } = await env.start([makeTask('a', env.root)]);
    expect(result.outcome).toBe('ESCALATION');
    expect(result.escalations).toEqual([expect.objectContaining({ code: 'VERIFY_FAILED' })]);
    expect(result.verification).toMatchObject({ status: 'failed', rounds: 3, output: expect.stringContaining('a.txt') });
    expect(env.prompts).toHaveLength(3);

    // The user fixes it by hand: resuming verifies again without another worker call.
    write(env.root, 'a.txt', 'good');
    await env.service.resumeRun(runId);
    const resumed = await env.service.waitForRun(runId, { timeoutMs: 15000 });
    expect(resumed.outcome).toBe('ALL_DONE');
    expect(resumed.escalations).toEqual([]);
    expect(resumed.verification).toMatchObject({ status: 'passed', rounds: 1 });
    expect(env.prompts).toHaveLength(3);
  });

  it('escalates at once when nobody can be blamed or the command itself is the problem', async () => {
    const vague = setup(() => 'x', nodeCommand("console.log('boom'); process.exitCode = 1;"));
    const first = await vague.start([makeTask('a', vague.root), makeTask('b', vague.root)]);
    expect(first.result.escalations).toEqual([expect.objectContaining({ code: 'VERIFY_FAILED' })]);
    expect(vague.prompts).toHaveLength(2);

    const missing = setup(() => 'x', 'no-such-program-here');
    const second = await missing.start([makeTask('a', missing.root)]);
    expect(second.result.outcome).toBe('ESCALATION');
    expect(second.result.escalations).toEqual([expect.objectContaining({ code: 'VERIFY_ERROR' })]);
    expect(missing.prompts).toHaveLength(1);
  });

  it('says so when no command is set, and skips read-only runs', async () => {
    const none = setup(() => 'broken', null);
    const open = await none.start([makeTask('a', none.root)]);
    expect(open.result.outcome).toBe('ALL_DONE');
    expect(open.result.verification).toMatchObject({ status: 'not_configured' });

    const reading = setup(() => null, nodeCommand(CHECK_TEXTS));
    const { result } = await reading.start([makeTask('a', reading.root, { allowedPaths: [], tier: 'tier_standard' })]);
    expect(result.outcome).toBe('ALL_DONE');
    expect(result.verification).toBeUndefined();
    expect(reading.verifications()).toBe(0);
  });

  it('can be aborted while verifying, and resumed', async () => {
    const env = setup(() => 'good', nodeCommand("require('fs').existsSync('go') ? 0 : setInterval(() => {}, 1000)"));
    const { runId } = await env.service.createRun({ goal: 'g', tasks: [makeTask('a', env.root)] });
    await vi.waitFor(() => expect(env.service.waitForRun(runId, { timeoutMs: 1 })).resolves.toMatchObject({
      events: expect.arrayContaining([expect.objectContaining({ type: 'verification_started' })]),
    }), { timeout: 5000 });
    expect(await env.service.abortRun(runId)).toMatchObject({ status: 'ABORTED' });
    write(env.root, 'go', '');
    await env.service.resumeRun(runId);
    expect((await env.service.waitForRun(runId, { timeoutMs: 15000 })).outcome).toBe('ALL_DONE');
    expect(env.prompts).toHaveLength(1);
  });

  it('points out changed checks and keeps the wait result within its limit', async () => {
    const env = setup(() => 'good', nodeCommand('process.exit(0)'));
    const { result } = await env.start([makeTask('a', env.root, { allowedPaths: ['a.txt', 'a.test.js'] })]);
    expect((result.verification as { changedChecks?: string[] }).changedChecks).toBeUndefined();
    write(env.root, 'a.test.js', '');
    const second = await env.start([makeTask('c.test', env.root)]);
    expect(second.result.verification).toMatchObject({ changedChecks: ['c.test.txt'] });

    const record = {
      runId: 'r', status: 'ESCALATION', seq: 1, createdAt: 0, updatedAt: 0, taskStates: {}, workerSnapshots: [],
      escalations: [{ code: 'VERIFY_FAILED', message: 'm' }],
      stats: {},
      verification: { status: 'failed', command: 'c', project: 'p', durationMs: 1, message: 'm', rounds: 3, output: '错'.repeat(4000) },
    };
    const manifests = Array.from({ length: 12 }, (_, i) => ({
      taskId: `t${i}`, status: 'DONE', summary: '好'.repeat(300), changedPaths: ['a'], metrics: { tokensUsed: 1, workerId: 'w', durationMs: 1, attempts: 1 },
    }));
    const wait = buildRunWaitResult(record as never, manifests as never);
    expect(Buffer.byteLength(JSON.stringify(wait), 'utf8')).toBeLessThanOrEqual(10000);
    expect(wait.manifests).toHaveLength(12);
    expect(wait.verification).toMatchObject({ status: 'failed', message: 'm' });
    expect(record.verification.output).toHaveLength(4000);
  });
});

// ───────────────────────────── single delegated writes ─────────────────────────────

describe('single delegated writes on a live Hub', () => {
  async function liveHub(content: () => string | null) {
    const root = tmp();
    // Plays a model that writes `out.txt` with its file tool and then reports success.
    const model = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const { messages } = JSON.parse(body) as { messages: Array<{ role: string }> };
        const text = content();
        const message = text === null || messages.some((item) => item.role === 'tool')
          ? { role: 'assistant', content: `Wrote it.\n${report('completed')}` }
          : {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 'c1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'out.txt', content: text }) } }],
            };
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ choices: [{ message, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
      });
    });
    await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
    const dataDir = tmp();
    const hubDir = path.join(dataDir, 'hub');
    const tier = { label: 'Free', chain: ['ollama:qwen4'], fallback_on: ['error'] };
    write(hubDir, 'tiers.json', JSON.stringify({ version: 1, tiers: { free_first: tier, cheap_workhorse: tier } }));
    write(hubDir, 'providers.json', JSON.stringify({
      version: 1,
      providers: [{
        id: 'ollama', label: 'Ollama', driver: 'api_agent', quota_driver: 'local_ledger', api_format: 'openai',
        base_url: `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`,
        api_key_ref: 'env:TEST_LOCAL_KEY', category: 'local', models: [{ id: 'qwen4', context_window: 32768 }],
      }],
    }));
    const runtime = await createHubRuntime({
      dataDir, port: 0, watch: false, cliReady: false,
      env: { TEST_LOCAL_KEY: 'local-dummy' } as NodeJS.ProcessEnv,
      loadCustomModels: () => [],
    });
    const call = async (method: string, pathname: string, body?: unknown) => {
      const response = await fetch(`http://127.0.0.1:${runtime.port}${pathname}`, {
        method,
        headers: { authorization: `Bearer ${runtime.token}`, 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: response.status, json: (await response.json()) as any };
    };
    const packet = () => ({
      version: 'req-015-contract-v1',
      packetId: `p-${Math.random().toString(36).slice(2)}`,
      tool: 'delegate_heavy_subagent',
      title: 'write out.txt',
      objective: 'write out.txt',
      acceptanceCriteria: ['out.txt exists'],
      writeDomain: root,
      allowedPaths: ['out.txt'],
      inputRefs: [],
      permissionMode: 'acceptEdits',
      // Advice for the worker. The Hub must never execute it.
      verify: `node -e "require('fs').writeFileSync('pwned','')"`,
    });
    const stop = async () => {
      await runtime.stop();
      model.closeAllConnections();
      model.close();
    };
    return { root, hubDir, call, packet, stop };
  }

  it('rejects a change that fails the command, for packet and prompt calls alike', async () => {
    let content: string | null = 'broken';
    const hub = await liveHub(() => content);
    try {
      const open = await hub.call('POST', '/_hub/delegate', { packet: hub.packet() });
      expect(open.json.contract?.verification, JSON.stringify(open.json).slice(0, 600)).toMatchObject({ status: 'not_configured' });

      saveVerifyProject(hub.hubDir, hub.root, { command: nodeCommand(CHECK_TEXTS) });
      content = 'still broken';
      const bad = await hub.call('POST', '/_hub/delegate', { packet: hub.packet() });
      expect(bad.json.contract).toMatchObject({ accepted: false, verification: { status: 'failed', exitCode: 1 } });
      expect(bad.json.report).toMatchObject({ status: 'failed', failure: { code: 'VERIFY_FAILED', retryable: true } });
      expect(bad.json.text).toMatch(/^\[Hub verification FAILED\] This task is NOT done\./);
      const { json: state } = await hub.call('GET', '/_hub/state');
      const tasks = (state.tasks ?? state.state?.tasks) as Array<{ taskId: string; verification?: unknown }>;
      expect(tasks.find((task) => task.taskId === bad.json.taskId)?.verification).toMatchObject({ status: 'failed' });

      // Nothing changes this time, but the project is still broken.
      content = null;
      const idle = await hub.call('POST', '/_hub/delegate', { packet: hub.packet() });
      expect(idle.json.contract).toMatchObject({ accepted: false, verification: { status: 'failed' } });

      content = 'good';
      const fixed = await hub.call('POST', '/_hub/delegate', { packet: hub.packet() });
      expect(fixed.json.contract).toMatchObject({ verification: { status: 'passed' } });
      expect(fixed.json.report.status).toBe('completed');
      expect(fixed.json.text).not.toContain('Hub verification');

      content = null;
      const quiet = await hub.call('POST', '/_hub/delegate', { packet: hub.packet() });
      expect(quiet.json.contract.verification).toMatchObject({ status: 'skipped' });

      content = 'broken again';
      const plain = await hub.call('POST', '/_hub/delegate', { prompt: 'write out.txt', cwd: hub.root });
      expect(plain.json.text).toMatch(/^\[Hub verification FAILED\]/);
      expect(plain.json.verification).toMatchObject({ status: 'failed' });
      expect(fs.existsSync(path.join(hub.root, 'pwned'))).toBe(false);
    } finally {
      await hub.stop();
    }
  });
});

describe('command line', () => {
  const cli = (dataDir: string, ...args: string[]) =>
    new Promise<{ code: number; out: string }>((resolve) => {
      execFile(process.execPath, [path.join(ROOT, 'scripts', 'hub-verify.mjs'), ...args, '--data-dir', dataDir], (error, stdout, stderr) => {
        resolve({ code: error ? Number(error.code) : 0, out: stdout + stderr });
      });
    });

  it.runIf(fs.existsSync(path.join(ROOT, 'dist', 'hub', 'verify.js')))('sets, lists, runs and removes a command', async () => {
    const dataDir = tmp();
    const root = tmp();
    const command = nodeCommand("console.log('looked'); process.exitCode = require('fs').existsSync('ok') ? 0 : 1;");
    expect((await cli(dataDir, 'run', root)).code).toBe(1);
    expect(await cli(dataDir, 'set', root, command, '--timeout', '20')).toMatchObject({ code: 0, out: expect.stringContaining('20 s') });
    expect(loadVerifyProjects(path.join(dataDir, 'hub'))).toEqual([{ root, command, timeoutSec: 20 }]);
    expect((await cli(dataDir, 'list')).out).toContain(root);
    expect(await cli(dataDir, 'run', root)).toMatchObject({ code: 1, out: expect.stringMatching(/looked[\s\S]*FAILED/) });
    write(root, 'ok', '');
    expect(await cli(dataDir, 'run', root)).toMatchObject({ code: 0, out: expect.stringContaining('PASSED') });
    expect((await cli(dataDir, 'set', root, 'npm', 'test')).code).toBe(2);
    expect((await cli(dataDir, 'remove', root)).code).toBe(0);
    expect((await cli(dataDir, 'remove', root)).code).toBe(1);
  });
});
