/**
 * Regression tests for four orchestrator defects:
 *  - tasks recorded as DONE without evidence (false completion),
 *  - upstream results never reaching dependent tasks,
 *  - failed runs that could not be resumed,
 * plus an end-to-end run through the real TaskManager and local file tools.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createOrchestratorService, createTaskManagerWorkerExecutor } from '../hub/orchestrator/adapters';
import {
  captureWorkspaceBaseline,
  diffWorkspaceBaseline,
  FileBlackboardStore,
  parseCompletionReport,
  stripCompletionReport,
  type DagTaskNode,
  type WorkerSlot,
} from '../hub/orchestrator';
import { createHubRuntime } from '../hub/index';
import { QuotaManager } from '../hub/quota';
import { HubStateStore } from '../hub/stateStore';
import { TaskManager } from '../hub/taskManager';
import type { ProviderConfig } from '../hub/types';
import { PathWriteLock } from '../hub/workspaceLock';

vi.setConfig({ testTimeout: 20000, hookTimeout: 20000 });

const tempDirs: string[] = [];
function tmp(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orch-evidence-')));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

const report = (status: string, summary = `${status} summary`): string =>
  `<subagent_report>${JSON.stringify({ status, summary })}</subagent_report>`;

function write(root: string, rel: string, content: string): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

function makeTask(id: string, overrides: Partial<DagTaskNode> = {}): DagTaskNode {
  return {
    taskId: id,
    title: `Task ${id}`,
    objective: `Complete objective ${id}`,
    dependsOn: [],
    tier: 'tier_standard',
    mode: 'batch_idempotent',
    writeDomain: '.',
    allowedPaths: [],
    inputUris: [],
    outputUri: `out/${id}.md`,
    acceptanceCriteria: ['verified'],
    ...overrides,
  };
}

function makeWorker(workerId = 'w1', overrides: Partial<WorkerSlot> = {}): WorkerSlot {
  return {
    workerId,
    providerId: `prov-${workerId}`,
    accountKey: 'default',
    tier: 'tier_standard',
    maxConcurrency: 4,
    inFlight: 0,
    state: 'IDLE',
    routable: true,
    ...overrides,
  };
}

interface FakeRequest {
  prompt: string;
  engine?: string;
  cwd?: string;
  signal?: AbortSignal;
}
type FakeReply = string | { text: string; modifiedFiles?: string[] };

/** TaskManager stand-in: `behave` plays the model and may touch the disk. */
function fakeTasks(behave: (taskId: string, request: FakeRequest) => FakeReply | Promise<FakeReply>) {
  const calls: Array<{ taskId: string; request: FakeRequest }> = [];
  const run = async (request: FakeRequest) => {
    const taskId = /^Task ID: (.+)$/m.exec(request.prompt)?.[1] ?? '';
    calls.push({ taskId, request });
    const reply = await behave(taskId, request);
    const result = typeof reply === 'string' ? { text: reply } : reply;
    return {
      taskId: 'bridge',
      metaLine: '',
      provider: 'prov',
      model: 'model',
      spent: '$0',
      tokens: { input: 1, output: 1 },
      sessionId: 's',
      ...result,
    };
  };
  return { calls, bridge: { runOffload: run, runDelegate: run } as never };
}

function hubStore(): HubStateStore {
  const state = {
    version: 1,
    routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
    providerSettings: {},
    cooldowns: {},
    quotas: {},
    tasks: [],
    subagentOverrides: {},
    disabledProviders: [],
    providerPriority: { enabled: false, order: [] },
    architecture: { mode: 'orchestrator' },
    peerReview: { enabled: false },
  };
  return {
    getState: () => state,
    getEffectiveState: () => state,
    getConfigs: () => ({ providers: { version: 1, providers: [] }, tiers: { version: 1, tiers: {} } }),
    getVisibleProviders: () => [],
  } as unknown as HubStateStore;
}

function makeService(bridge: never, extra: Record<string, unknown> = {}) {
  return createOrchestratorService({
    store: hubStore(),
    tasks: bridge,
    workerSlots: [makeWorker()],
    longPollMaxMs: 5000,
    longPollDefaultMs: 5000,
    ...extra,
  });
}

describe('workspace evidence', () => {
  it('reports real additions, edits and deletions in the style of the allowed path', async () => {
    const root = tmp();
    write(root, 'src/edit.ts', 'one');
    write(root, 'src/same.ts', 'same');
    write(root, 'src/gone.ts', 'bye');
    write(root, 'other/outside.ts', 'x');
    const relative = { writeDomain: root, allowedPaths: ['src'] };
    const absolute = { writeDomain: root, allowedPaths: [path.join(root, 'src')] };
    const before = await captureWorkspaceBaseline(root, relative);
    const beforeAbs = await captureWorkspaceBaseline(root, absolute);

    write(root, 'src/edit.ts', 'two');
    write(root, 'src/same.ts', 'same');
    write(root, 'src/new/deep.ts', 'new');
    write(root, 'src/node_modules/dep/index.js', 'ignored');
    write(root, 'other/outside.ts', 'changed outside');
    fs.unlinkSync(path.join(root, 'src/gone.ts'));

    const changes = await diffWorkspaceBaseline(before, relative);
    expect(changes.changedPaths).toEqual(['src/edit.ts', 'src/gone.ts', 'src/new/deep.ts']);
    expect(changes.diffHash).toMatch(/^[a-f0-9]{64}$/);
    expect(changes.truncated).toBe(false);
    const posixRoot = root.replace(/\\/g, '/');
    expect((await diffWorkspaceBaseline(beforeAbs, absolute)).changedPaths).toEqual(
      ['src/edit.ts', 'src/gone.ts', 'src/new/deep.ts'].map((file) => `${posixRoot}/${file}`),
    );
  });

  it('honours globs, explicit files and directories that do not exist yet', async () => {
    const root = tmp();
    write(root, 'src/a.ts', '1');
    write(root, 'src/a.md', '1');
    const scope = { writeDomain: '.', allowedPaths: ['src/*.ts', 'gen', 'notes.txt'] };
    const before = await captureWorkspaceBaseline(root, scope);
    expect((await diffWorkspaceBaseline(before, scope)).changedPaths).toEqual([]);
    write(root, 'src/a.ts', '2');
    write(root, 'src/a.md', '2');
    write(root, 'gen/out.json', '{}');
    write(root, 'notes.txt', 'n');
    expect((await diffWorkspaceBaseline(before, scope)).changedPaths).toEqual([
      'gen/out.json',
      'notes.txt',
      'src/a.ts',
    ]);
  });

  it('never presents an incomplete scan as added or deleted files', async () => {
    const root = tmp();
    for (const name of ['a', 'b', 'c', 'd']) write(root, `src/${name}.ts`, name);
    const scope = { writeDomain: '.', allowedPaths: ['src'] };
    const before = await captureWorkspaceBaseline(root, scope, { maxFiles: 2 });
    expect(before.truncated).toBe(true);
    const unchanged = await diffWorkspaceBaseline(before, scope);
    expect(unchanged).toMatchObject({ changedPaths: [], diffHash: '', truncated: true });
    write(root, 'src/a.ts', 'edited');
    expect((await diffWorkspaceBaseline(before, scope)).changedPaths).toEqual(['src/a.ts']);
  });

  it('parses explicit outcomes and ignores the echoed template', () => {
    expect(parseCompletionReport(`ok\n${report('completed', 'done it')}`)).toEqual({
      status: 'completed',
      summary: 'done it',
    });
    expect(parseCompletionReport(report('blocked'))?.status).toBe('needs_input');
    expect(parseCompletionReport(report('partial'))?.status).toBe('failed');
    expect(parseCompletionReport('<subagent_report>{"status":"failed","summary":"cut o')?.status).toBe('failed');
    expect(parseCompletionReport(report('completed|failed|needs_input'))).toBeNull();
    expect(parseCompletionReport('All done, tests pass.')).toBeNull();
    expect(stripCompletionReport(`body\n${report('completed')}`)).toBe('body');
  });
});

describe('false completion', () => {
  const ctx = (attempt = 1) => ({ runId: 'run-1', attempt, signal: new AbortController().signal });

  async function runWrite(
    behave: (root: string) => FakeReply,
    overrides: Partial<DagTaskNode> = {},
  ) {
    const root = tmp();
    write(root, 'src/a.ts', 'original');
    const { bridge } = fakeTasks(() => behave(root));
    const executor = createTaskManagerWorkerExecutor({ tasks: bridge });
    return executor.run(
      makeTask('t1', { writeDomain: root, allowedPaths: ['src'], ...overrides }),
      makeWorker(),
      ctx(),
    );
  }

  it('rejects a completed report when nothing changed on disk', async () => {
    const manifest = await runWrite(() => `{"changedPaths":["src/a.ts"]}\n${report('completed')}`);
    expect(manifest).toMatchObject({
      status: 'FAILED_LOGIC',
      changedPaths: [],
      failure: { code: 'NO_CHANGES_DETECTED', class: 'task_fault' },
    });
  });

  it('rejects a rewrite with identical content even if a tool recorded it', async () => {
    for (const allowedPaths of [['src'], 'absolute'] as const) {
      const root = tmp();
      write(root, 'src/a.ts', 'original');
      const { bridge } = fakeTasks(() => {
        write(root, 'src/a.ts', 'original');
        return { text: report('completed'), modifiedFiles: ['src/a.ts'] };
      });
      const task = makeTask('t1', {
        writeDomain: root,
        allowedPaths: allowedPaths === 'absolute' ? [path.join(root, 'src')] : [...allowedPaths],
      });
      const manifest = await createTaskManagerWorkerExecutor({ tasks: bridge }).run(task, makeWorker(), ctx());
      expect(manifest.failure?.code).toBe('NO_CHANGES_DETECTED');
    }
  });

  it('rejects empty replies, honest failures and unconfirmed completion', async () => {
    const edit = (root: string) => write(root, 'src/a.ts', 'changed');
    expect((await runWrite((root) => (edit(root), '  '))).failure?.code).toBe('EMPTY_OUTPUT');
    expect(
      (await runWrite((root) => (edit(root), `Tests fail.\n${report('failed', 'tests fail')}`))).failure,
    ).toMatchObject({ code: 'WORKER_REPORTED_FAILURE', message: 'tests fail' });
    expect((await runWrite((root) => (edit(root), report('needs_input')))).failure?.code).toBe('WORKER_NEEDS_INPUT');
    expect((await runWrite((root) => (edit(root), 'All done!'))).failure?.code).toBe('COMPLETION_REPORT_MISSING');
  });

  it('requires a declared output file and accepts allowNoChanges only when asked', async () => {
    const missing = await runWrite((root) => (write(root, 'src/a.ts', 'changed'), report('completed')), {
      outputUri: 'src/result.md',
    });
    expect(missing.failure?.code).toBe('OUTPUT_MISSING');
    const allowed = await runWrite(() => report('completed', 'already formatted'), { allowNoChanges: true });
    expect(allowed).toMatchObject({ status: 'DONE', changedPaths: [] });
  });

  it('records disk changes, not claims, for a genuine completion', async () => {
    const manifest = await runWrite(
      (root) => (write(root, 'src/a.ts', 'changed'), `{"changedPaths":["src/lie.ts"]}\n${report('completed', 'edited a')}`),
    );
    expect(manifest).toMatchObject({ status: 'DONE', summary: 'edited a', changedPaths: ['src/a.ts'] });
    expect(manifest.diffHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('applies the same honesty rules to read-only tasks without demanding a report', async () => {
    const run = async (text: string) => {
      const { bridge } = fakeTasks(() => text);
      return createTaskManagerWorkerExecutor({ tasks: bridge }).run(makeTask('t1'), makeWorker(), ctx());
    };
    expect((await run('')).failure?.code).toBe('EMPTY_OUTPUT');
    expect((await run(report('failed'))).failure?.code).toBe('WORKER_REPORTED_FAILURE');
    expect((await run('Findings: none')).status).toBe('DONE');
  });

  it('counts files written by an interrupted attempt, also after a restart', async () => {
    const root = tmp();
    const blobs = new FileBlackboardStore(path.join(tmp(), 'orchestrator'));
    const task = makeTask('t1', { writeDomain: root, allowedPaths: ['src'] });
    const first = fakeTasks(() => {
      write(root, 'src/a.ts', 'written before the crash');
      throw new Error('connection lost');
    });
    await expect(
      createTaskManagerWorkerExecutor({ tasks: first.bridge, blobs }).run(task, makeWorker(), ctx(1)),
    ).rejects.toThrow('connection lost');
    const second = fakeTasks(() => report('completed', 'was already finished'));
    const manifest = await createTaskManagerWorkerExecutor({ tasks: second.bridge, blobs }).run(
      task,
      makeWorker(),
      ctx(2),
    );
    expect(manifest).toMatchObject({ status: 'DONE', changedPaths: ['src/a.ts'] });
  });

  it('ends the run in ESCALATION and skips dependents when a worker only pretends', async () => {
    const root = tmp();
    const { bridge, calls } = fakeTasks(() => report('completed', 'implemented everything'));
    const service = makeService(bridge);
    const { runId } = await service.createRun({
      goal: 'pretend',
      tasks: [
        makeTask('build', { writeDomain: root, allowedPaths: ['src'] }),
        makeTask('verify', { dependsOn: ['build'] }),
      ],
    });
    const result = await service.waitForRun(runId, { timeoutMs: 5000 });
    expect(result.outcome).toBe('ESCALATION');
    expect(result.stats).toMatchObject({ done: 0 });
    expect(calls.map((call) => call.taskId)).toEqual(['build', 'build']);
    // The retry is told why the first attempt was refused.
    expect(calls[1].request.prompt).toContain('no file inside allowedPaths changed');
  });
});

describe('upstream results', () => {
  it('hands the full upstream reply to dependents and stores it on the blackboard', async () => {
    const hubDir = path.join(tmp(), 'hub');
    const research = `${'fact line\n'.repeat(600)}    indented: "FINAL-FACT"`;
    const { bridge, calls } = fakeTasks((taskId) =>
      taskId === 'research' ? `${research}\n${report('completed', 'short')}` : report('completed', 'used it'),
    );
    const service = makeService(bridge, { hubDir });
    const { runId } = await service.createRun({
      goal: 'handoff',
      tasks: [makeTask('research'), makeTask('unrelated'), makeTask('write', { dependsOn: ['research'] })],
    });
    expect((await service.waitForRun(runId, { timeoutMs: 5000 })).outcome).toBe('ALL_DONE');
    const prompt = calls.find((call) => call.taskId === 'write')!.request.prompt;
    expect(prompt).toContain(research);
    expect(prompt).toContain('Upstream task: research');
    expect(prompt).not.toContain('Upstream task: unrelated');
    const stored = new FileBlackboardStore(path.join(hubDir, 'orchestrator'));
    expect(stored.loadTaskBlob(runId, 'research', 'output.md')).toBe(research);
  });

  it('redacts secrets, shares the budget and keeps the report instructions intact', async () => {
    const huge = `HEAD ${'x'.repeat(60_000)} TAIL`;
    const { bridge, calls } = fakeTasks((taskId) => {
      if (taskId === 'big') return huge;
      if (taskId === 'small') return 'small result api_key=abcdef123456';
      return 'joined';
    });
    const service = makeService(bridge);
    const { runId } = await service.createRun({
      goal: 'budget',
      tasks: [
        makeTask('big'),
        makeTask('small'),
        makeTask('join', { dependsOn: ['big', 'small'], objective: 'o'.repeat(20_000) }),
      ],
    });
    expect((await service.waitForRun(runId, { timeoutMs: 5000 })).outcome).toBe('ALL_DONE');
    const prompt = calls.find((call) => call.taskId === 'join')!.request.prompt;
    expect(prompt.length).toBeLessThanOrEqual(50_000);
    expect(prompt).toContain('small result api_key=[REDACTED]');
    expect(prompt).toMatch(/HEAD x+\n\[\.\.\. \d+ characters omitted \.\.\.\]\nx+ TAIL/);
    expect(prompt.trimEnd().endsWith('</subagent_report>')).toBe(true);
  });
});

describe('resume after failure', () => {
  const chain = [makeTask('a'), makeTask('b', { dependsOn: ['a'] }), makeTask('c', { dependsOn: ['b'] })];

  it('re-runs only failed and skipped tasks within the same process', async () => {
    let fixed = false;
    const { bridge, calls } = fakeTasks((taskId) => {
      if (taskId === 'b' && !fixed) return report('failed', 'missing credentials');
      return `${taskId}-result\n${report('completed', `${taskId} ok`)}`;
    });
    const service = makeService(bridge);
    const { runId } = await service.createRun({ goal: 'resume', tasks: chain });
    const failed = await service.waitForRun(runId, { timeoutMs: 5000 });
    expect(failed.outcome).toBe('ESCALATION');
    expect(failed.escalations?.length).toBeGreaterThan(0);

    fixed = true;
    calls.length = 0;
    expect(await service.resumeRun(runId)).toMatchObject({ ok: true, runId, resumed: true });
    const done = await service.waitForRun(runId, { timeoutMs: 5000 });
    expect(done.outcome).toBe('ALL_DONE');
    expect(done.stats).toMatchObject({ total: 3, done: 3 });
    expect(done.escalations ?? []).toHaveLength(0);
    expect(calls.map((call) => call.taskId)).toEqual(['b', 'c']);
    expect(calls[0].request.prompt).toContain('a-result');
    expect(calls[0].request.prompt).toContain('missing credentials');
    expect(service.readManifest(runId, 'b').manifest).toMatchObject({ status: 'DONE', summary: 'b ok' });
  });

  it('resumes after a Hub restart, keeps upstream output and uses newly added workers', async () => {
    const hubDir = path.join(tmp(), 'hub');
    const broken = fakeTasks((taskId) =>
      taskId === 'a' ? `a-result\n${report('completed')}` : report('failed', 'model too weak'),
    );
    const before = makeService(broken.bridge, { hubDir });
    const { runId } = await before.createRun({ goal: 'restart', tasks: chain });
    expect((await before.waitForRun(runId, { timeoutMs: 5000 })).outcome).toBe('ESCALATION');

    const healthy = fakeTasks((taskId) => `${taskId}\n${report('completed')}`);
    const after = makeService(healthy.bridge, { hubDir, workerSlots: [makeWorker('w2')] });
    await after.resumeRun(runId);
    expect((await after.waitForRun(runId, { timeoutMs: 5000 })).outcome).toBe('ALL_DONE');
    expect(healthy.calls.map((call) => call.taskId)).toEqual(['b', 'c']);
    expect(healthy.calls[0].request).toMatchObject({ engine: 'prov-w2' });
    expect(healthy.calls[0].request.prompt).toContain('a-result');
  });

  it('refuses a run that is still executing but allows one that was aborted', async () => {
    let hang = true;
    const { bridge, calls } = fakeTasks(
      (_taskId, request) =>
        new Promise<string>((resolve, reject) => {
          if (!hang) return resolve(report('completed'));
          request.signal?.addEventListener('abort', () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
          );
        }),
    );
    const service = makeService(bridge);
    const { runId } = await service.createRun({ goal: 'abort', tasks: [makeTask('a')] });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await expect(service.resumeRun(runId)).rejects.toMatchObject({ code: 'ORCH_RUN_EXISTS', status: 409 });
    await service.abortRun(runId);
    hang = false;
    await service.resumeRun(runId);
    expect((await service.waitForRun(runId, { timeoutMs: 5000 })).outcome).toBe('ALL_DONE');
  });
});

describe('end to end through the real TaskManager', () => {
  function seed(respond: (body: { messages: Array<{ role: string; content: unknown }> }) => unknown) {
    const dataDir = tmp();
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
    const env = { TEST_MOCK_KEY: 'test-key' } as NodeJS.ProcessEnv;
    const store = new HubStateStore({ dataDir, watch: false, cliReady: true, env });
    store.setArchitectureMode('orchestrator');
    const tasks = new TaskManager({
      store,
      quota: new QuotaManager({ store, hubDir }),
      hubDir,
      cliReady: true,
      pathLock: new PathWriteLock(),
      resolveDeps: { env },
      fetch: (async (_url: unknown, init?: RequestInit) =>
        new Response(
          JSON.stringify({
            choices: [{ message: respond(JSON.parse(String(init?.body))), finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )) as unknown as typeof fetch,
    });
    return createOrchestratorService({
      store,
      tasks,
      hubDir,
      workerSlots: (['tier_fast', 'tier_standard'] as const).map((tier) =>
        makeWorker(tier, { providerId: 'mockapi', tier }),
      ),
      longPollMaxMs: 10000,
      longPollDefaultMs: 10000,
    });
  }

  for (const style of ['relative', 'absolute'] as const) {
    it(`lets an API worker write inside an absolute write domain (${style} allowedPaths)`, async () => {
      const project = tmp();
      const service = seed((body) =>
        body.messages.some((message) => message.role === 'tool')
          ? { role: 'assistant', content: `Created the file.\n${report('completed', 'created a.ts')}` }
          : {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'tc1',
                  type: 'function',
                  function: {
                    name: 'write_file',
                    arguments: JSON.stringify({ path: 'src/a.ts', content: 'export const a = 1;\n' }),
                  },
                },
              ],
            },
      );
      const { runId } = await service.createRun({
        goal: 'write a file',
        tasks: [
          makeTask('t1', {
            tier: 'tier_fast',
            writeDomain: project,
            allowedPaths: [style === 'absolute' ? path.join(project, 'src') : 'src'],
          }),
        ],
      });
      const result = await service.waitForRun(runId, { timeoutMs: 10000 });
      expect(result.outcome).toBe('ALL_DONE');
      expect(fs.readFileSync(path.join(project, 'src/a.ts'), 'utf8')).toBe('export const a = 1;\n');
      const { changedPaths } = service.readManifest(runId, 't1').manifest;
      expect(changedPaths).toHaveLength(1);
      expect(changedPaths[0].endsWith('src/a.ts')).toBe(true);
    });
  }

  it('does not accept an API worker that never used its tools', async () => {
    const project = tmp();
    const service = seed(() => ({ role: 'assistant', content: report('completed', 'done, trust me') }));
    const { runId } = await service.createRun({
      goal: 'write a file',
      tasks: [makeTask('t1', { writeDomain: project, allowedPaths: ['src'] })],
    });
    const result = await service.waitForRun(runId, { timeoutMs: 10000 });
    expect(result.outcome).toBe('ESCALATION');
    expect(service.readManifest(runId, 't1').manifest.failure?.code).toBe('NO_CHANGES_DETECTED');
  });
});

describe('live Hub keeps one orchestrator across requests', () => {
  it('aborts a running run and refuses to resume it while it is still executing', async () => {
    let requests = 0;
    let dropped = 0;
    // A model that never answers keeps the run active until it is aborted.
    const model = http.createServer((req, res) => {
      requests += 1;
      req.resume();
      res.on('close', () => { dropped += 1; });
    });
    await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-live-run-'));
    fs.mkdirSync(path.join(dataDir, 'hub'));
    const tier = { label: 'Free', chain: ['ollama:qwen4'], fallback_on: ['error'] };
    fs.writeFileSync(path.join(dataDir, 'hub', 'tiers.json'), JSON.stringify({ version: 1, tiers: { free_first: tier, cheap_workhorse: tier } }));
    fs.writeFileSync(path.join(dataDir, 'hub', 'providers.json'), JSON.stringify({
      version: 1,
      providers: [{
        id: 'ollama',
        label: 'Ollama',
        driver: 'api_agent',
        quota_driver: 'local_ledger',
        api_format: 'openai',
        base_url: `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`,
        api_key_ref: 'env:TEST_LOCAL_KEY',
        category: 'local',
        models: [{ id: 'qwen4', context_window: 32768 }],
      }],
    }));
    const runtime = await createHubRuntime({
      dataDir,
      port: 0,
      watch: false,
      cliReady: false,
      env: { TEST_LOCAL_KEY: 'local-dummy' } as NodeJS.ProcessEnv,
      loadCustomModels: () => [],
    });
    const post = async (pathname: string, body: unknown) => {
      const response = await fetch(`http://127.0.0.1:${runtime.port}${pathname}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${runtime.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: response.status, json: (await response.json()) as any };
    };
    try {
      const created = await post('/_hub/orchestrator/runs', {
        dag: { version: 1, dagId: 'live', goal: 'x', tasks: [makeTask('a', { writeDomain: dataDir, allowedPaths: ['a.ts'] })] },
      });
      expect(created.status).toBe(200);
      await vi.waitFor(() => expect(requests).toBe(1), { timeout: 5000 });
      const run = `/_hub/orchestrator/runs/${created.json.runId}`;

      expect(await post(`${run}/resume`, {})).toMatchObject({ status: 409, json: { code: 'ORCH_RUN_EXISTS' } });
      expect(await post(`${run}/abort`, {})).toMatchObject({ status: 200, json: { status: 'ABORTED' } });
      await vi.waitFor(() => expect(dropped).toBe(1), { timeout: 5000 });
      expect(requests).toBe(1);
    } finally {
      await runtime.stop();
      model.closeAllConnections();
      model.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
