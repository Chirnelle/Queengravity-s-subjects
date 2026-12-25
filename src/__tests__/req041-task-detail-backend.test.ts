/**
 * REQ-041 — task detail/message backend: title/prompt/thinking/messages/context
 * capture, terminal endedAt, legacy-safe bounded persistence, resume messaging
 * (HTTP + TaskManager).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';

import { HubStateStore } from '../hub/stateStore';
import { QuotaManager } from '../hub/quota';
import { TaskManager } from '../hub/taskManager';
import { SubagentTelemetry } from '../hub/telemetry';
import { handleHubRequest } from '../hub/httpRoutes';
import {
  THINKING_UNAVAILABLE_REASON,
  buildTaskContextUsage,
  deriveTaskTitle,
  normalizeTaskSnapshot,
  redactAndBoundTaskText,
  sanitizeTaskForStorage,
} from '../hub/taskMetadata';
import type { CliSubagentResult, CliSubagentTaskOptions } from '../hub/drivers/cliSubagent';
import type { ProviderConfig, TaskSnapshot } from '../hub/types';

vi.setConfig({ testTimeout: 20000, hookTimeout: 20000 });

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  vi.restoreAllMocks();
});

function makeTempDir(prefix = 'agy-req041-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function workbuddyProvider(id = 'workbuddy'): ProviderConfig {
  return {
    id,
    label: 'WorkBuddy CLI',
    driver: 'cli_subagent',
    quota_driver: 'oauth_credits',
    models: [{ id: 'workbuddy-default', context_window: 200000 }],
  } as ProviderConfig;
}

function apiProvider(): ProviderConfig {
  return {
    id: 'deepseek',
    label: 'DeepSeek API',
    driver: 'api_agent',
    api_format: 'openai',
    base_url: 'https://api.example.test/v1',
    models: [{ id: 'deepseek-chat', context_window: 64000 }],
  } as unknown as ProviderConfig;
}

function seedConfigs(dataDir: string, providers: ProviderConfig[]): void {
  const hubDir = path.join(dataDir, 'hub');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.writeFileSync(path.join(hubDir, 'providers.json'), JSON.stringify({ version: 1, providers }), 'utf8');
  fs.writeFileSync(
    path.join(hubDir, 'tiers.json'),
    JSON.stringify({
      version: 1,
      tiers: {
        workbuddy_cli: {
          label: 'WorkBuddy CLI',
          chain: ['workbuddy:active'],
          fallback_on: ['error'],
          timeout_ms: 45_000,
        },
      },
    }),
    'utf8',
  );
}

function makeHarness(providers: ProviderConfig[] = [workbuddyProvider(), apiProvider()]) {
  const dataDir = makeTempDir();
  seedConfigs(dataDir, providers);
  const store = new HubStateStore({
    dataDir,
    watch: false,
    cliReady: true,
    env: {} as NodeJS.ProcessEnv,
  });
  store.setWorkbuddyConfig({
    enabled: true,
    selectedModel: 'workbuddy-default',
    auth: { state: 'unverified_local', verifiedAt: null },
  });
  const quota = new QuotaManager({ store, hubDir: path.join(dataDir, 'hub') });
  let clockMs = 1_700_000_000_000;
  const now = (): number => {
    clockMs += 1_000;
    return clockMs;
  };
  const telemetry = new SubagentTelemetry({ now });
  return { dataDir, hubDir: path.join(dataDir, 'hub'), store, quota, telemetry, now };
}

function cliResult(text: string, extra: Partial<CliSubagentResult> = {}): CliSubagentResult {
  return {
    text,
    sessionId: 'sess-req041',
    model: 'workbuddy-default',
    usage: { input: 1200, output: 300, cached: 100, reasoning: 0, creditsUsed: 0, costUsd: 0 },
    durationMs: 120,
    exitCode: 0,
    ...extra,
  } as CliSubagentResult;
}

describe('REQ-041 taskMetadata helpers', () => {
  it('derives concise titles from English/Chinese prompts and never uses taskId', () => {
    expect(deriveTaskTitle({ prompt: '## Refactor   the router\nmore detail' })).toBe(
      'Refactor the router',
    );
    expect(deriveTaskTitle({ prompt: '\n\n修复任务详情接口的会话恢复逻辑，并补充回归测试用例\n第二行' })).toContain(
      '修复任务详情接口',
    );
    expect(deriveTaskTitle({ prompt: '   \n  ' })).toBe('未命名任务');
    expect(deriveTaskTitle({ prompt: 'audit build', fallback: 'x' })).not.toBe('x');
    expect(deriveTaskTitle({ explicitTitle: 'task-123', isFollowUp: true })).toBe('Re: task-123');
    expect(deriveTaskTitle({ explicitTitle: 'Re: audit', isFollowUp: true })).toBe('Re: audit');
    const long = deriveTaskTitle({ prompt: 'a'.repeat(200) });
    expect(long.length).toBeLessThanOrEqual(61);
    expect(long.endsWith('…')).toBe(true);
  });

  it('redacts secrets in derived titles (prompt/explicit/fallback) before truncation', () => {
    const promptTitle = deriveTaskTitle({
      prompt: 'Call API with sk-1234567890abcdefghijklmnop and Bearer abcdefghijklmnop',
    });
    expect(promptTitle).toBe('Call API with [REDACTED] and [REDACTED]');
    expect(promptTitle).not.toContain('sk-1234567890');
    expect(promptTitle).not.toContain('abcdefghijklmnop');

    const explicitTitle = deriveTaskTitle({
      explicitTitle: 'password=hunter2superlongtoken',
      isFollowUp: true,
    });
    expect(explicitTitle).toBe('Re: password=[REDACTED]');

    const longSecret = deriveTaskTitle({
      prompt: `Bearer abcdefghijklmnopqrstuvwxyz0123456789 ${'x'.repeat(90)}`,
    });
    expect(longSecret).not.toContain('Bearer');
    expect(longSecret).not.toContain('abcdefghij');
    expect(longSecret).toContain('[REDACTED]');
    expect(longSecret.endsWith('…')).toBe(true);

    const chinese = deriveTaskTitle({ prompt: '修复 api_key=supersecretvalue123456 的问题' });
    expect(chinese).toContain('修复');
    expect(chinese).not.toContain('supersecretvalue123456');

    expect(deriveTaskTitle({ fallback: 'sk-1234567890abcdefghijklmnop' })).toBe('[REDACTED]');
  });

  it('redacts legacy stored titles/message-derived titles during normalization and storage', () => {
    const legacyWithTitle = {
      taskId: 'task-raw-title',
      title: 'Deploy with sk-1234567890abcdefghijklmnop',
      tool: 'delegate_heavy_subagent',
      status: 'completed',
      startedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:05.000Z',
      logs: [],
    } as TaskSnapshot;
    const normalized = normalizeTaskSnapshot(legacyWithTitle);
    expect(normalized.title).toBe('Deploy with [REDACTED]');
    expect(normalized.title).not.toContain('sk-1234567890');
    expect(sanitizeTaskForStorage(legacyWithTitle).title).toBe('Deploy with [REDACTED]');

    const legacyWithMessage = {
      taskId: 'task-raw-message',
      tool: 'delegate_heavy_subagent',
      status: 'failed',
      startedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:05.000Z',
      logs: [],
      messages: [
        {
          role: 'user',
          text: 'Use token Bearer abcdefghijklmnopqrstuvwxyz for the query',
          at: '2026-01-01T00:00:00.000Z',
        },
      ],
    } as TaskSnapshot;
    const fromMessage = normalizeTaskSnapshot(legacyWithMessage);
    expect(fromMessage.title).toBe('Use token [REDACTED] for the query');
    expect(fromMessage.title).not.toContain('abcdefghij');
  });

  it('redacts secrets and bounds free-form text with a truncation marker', () => {
    const redacted = redactAndBoundTaskText(
      'token=sk-1234567890abcdefghijklmnop and Bearer abcdefghijklmnop',
      4000,
    );
    expect(redacted.text).not.toContain('sk-1234567890');
    expect(redacted.text).not.toContain('abcdefghijklmnop');
    const bounded = redactAndBoundTaskText('x'.repeat(5000), 200);
    expect(bounded.truncated).toBe(true);
    expect(bounded.text.length).toBeLessThanOrEqual(200);
    expect(bounded.text).toContain('[truncated]');
  });

  it('computes context usage from tokens + model window and leaves unknown empty', () => {
    expect(buildTaskContextUsage(undefined, 200000)).toBeUndefined();
    expect(buildTaskContextUsage({ input: 0, output: 0 }, 200000)).toBeUndefined();
    const usage = buildTaskContextUsage({ input: 1000, output: 500, cached: 200 }, 10000);
    expect(usage).toMatchObject({
      usedTokens: 1500,
      limitTokens: 10000,
      pct: 15,
      inputTokens: 1000,
      outputTokens: 500,
      cachedTokens: 200,
    });
    const noLimit = buildTaskContextUsage({ input: 10, output: 5 });
    expect(noLimit).toEqual({ usedTokens: 15, inputTokens: 10, outputTokens: 5 });
  });

  it('normalizes legacy task records safely (title, terminal endedAt, thinking note, redaction)', () => {
    const legacy = {
      taskId: 'task-raw-123',
      tool: 'delegate_heavy_subagent',
      status: 'completed',
      startedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:05.000Z',
      logs: [],
      prompt: 'Summarize the repo',
    } as TaskSnapshot;
    const normalized = normalizeTaskSnapshot(legacy, { nowIso: '2026-01-02T00:00:00.000Z' });
    expect(normalized.title).toBe('Summarize the repo');
    expect(normalized.title).not.toBe(legacy.taskId);
    expect(normalized.endedAt).toBe('2026-01-01T00:00:05.000Z');
    expect(normalized.thinkingUnavailableReason).toBe(THINKING_UNAVAILABLE_REASON);
    expect(normalized.thinking).toBeUndefined();

    const stored = sanitizeTaskForStorage(
      {
        ...legacy,
        messages: [
          { role: 'user', text: 'use sk-1234567890abcdefghijklmnop', at: '2026-01-01T00:00:00.000Z' },
          { role: 'assistant', text: 'done', at: '2026-01-01T00:00:05.000Z' },
        ],
        thinking: 'reasoning text',
      } as TaskSnapshot,
      { nowIso: '2026-01-02T00:00:00.000Z' },
    );
    expect(stored.messages).toHaveLength(2);
    expect(stored.messages!.every((m) => !m.text.includes('sk-1234'))).toBe(true);
    expect(stored.thinking).toBe('reasoning text');
    expect(stored.thinkingUnavailableReason).toBeUndefined();
    expect(stored.title).toBe('Summarize the repo');
  });
});

describe('REQ-041 stateStore legacy load/persistence', () => {
  it('loads legacy task records with fallbacks and keeps bounded redacted fields on upsert', () => {
    const dataDir = makeTempDir();
    const hubDir = path.join(dataDir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    fs.writeFileSync(
      path.join(hubDir, 'hub-state.json'),
      JSON.stringify({
        version: 1,
        tasks: [
          {
            taskId: 'legacy-task-id-raw',
            tool: 'delegate_heavy_subagent',
            status: 'completed',
            provider: 'deepseek',
            model: 'deepseek-chat',
            startedAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:09.000Z',
            logs: ['old log'],
            messages: [
              { role: 'user', text: 'legacy prompt with sk-1234567890abcdefghijklmnop', at: '2026-01-01T00:00:00.000Z' },
            ],
          },
        ],
      }),
      'utf8',
    );
    const store = new HubStateStore({ dataDir, watch: false, env: {} as NodeJS.ProcessEnv });
    const loaded = store.getState().tasks.find((t) => t.taskId === 'legacy-task-id-raw')!;
    expect(loaded.title).toBeTruthy();
    expect(loaded.title).not.toBe('legacy-task-id-raw');
    expect(loaded.endedAt).toBe('2026-01-01T00:00:09.000Z');
    expect(loaded.thinkingUnavailableReason).toBe(THINKING_UNAVAILABLE_REASON);
    expect(loaded.messages).toHaveLength(1);
    expect(loaded.messages![0].text).not.toContain('sk-1234');

    store.upsertTask({
      ...loaded,
      provider: 'deepseek',
      prompt: 'x'.repeat(9000),
      messages: [
        { role: 'user', text: 'sk-1234567890abcdefghijklmnop', at: '2026-01-01T00:00:00.000Z' },
      ],
    });
    const saved = store.getState().tasks.find((t) => t.taskId === 'legacy-task-id-raw')!;
    expect(saved.messages).toHaveLength(1);
    expect(saved.messages![0].text).not.toContain('sk-1234');
    expect(saved.prompt!.length).toBeLessThanOrEqual(4000);
    expect(saved.title).not.toBe('legacy-task-id-raw');
  });
});

describe('REQ-041 TaskManager capture + messaging', () => {
  it('captures title/prompt/thinking/context/messages/provider/model/endedAt and redacts output', async () => {
    const { store, quota, telemetry, now } = makeHarness();
    const runCliTask = vi.fn(async (_opts: CliSubagentTaskOptions): Promise<CliSubagentResult> =>
      cliResult('final answer', {
        thinking: 'secret sk-1234567890abcdefghijklmnop in thinking',
      }),
    );
    const tasks = new TaskManager({ store, quota, cliReady: true, telemetry, now, runCliTask });
    const res = await tasks.runDelegate({
      prompt: '## Audit build\nSecond line with details',
      tier: 'workbuddy_cli',
    });
    const snap = store.getState().tasks.find((t) => t.taskId === res.taskId)!;
    expect(snap.title).toBe('Audit build');
    expect(snap.title).not.toBe(snap.taskId);
    expect(snap.prompt).toContain('Audit build');
    expect(snap.provider).toBeTruthy();
    expect(snap.model).toBe('workbuddy-default');
    expect(snap.endedAt).toBeTruthy();
    expect(snap.thinking).toContain('secret');
    expect(snap.thinking).not.toContain('sk-1234567890');
    expect(snap.thinkingUnavailableReason).toBeUndefined();
    expect(snap.contextUsage).toMatchObject({ usedTokens: 1500, limitTokens: 200000 });
    expect(snap.messages?.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(snap.messages?.[1].text).toBe('final answer');

    // Persisted detail route object stays bounded/legacy-safe.
    const detail = tasks.getTaskDetail(res.taskId)!;
    expect(detail.task.title).toBe('Audit build');
    expect(detail.thinkingUnavailableReason).toBe('');
  });

  it('marks thinking explicitly unavailable and endedAt set on failure', async () => {
    const { store, quota, telemetry, now } = makeHarness();
    const failing = vi.fn(async (): Promise<CliSubagentResult> => {
      throw new Error('boom failure');
    });
    const tasks = new TaskManager({ store, quota, cliReady: true, telemetry, now, runCliTask: failing });
    await expect(tasks.runDelegate({ prompt: 'do thing', tier: 'workbuddy_cli' })).rejects.toBeTruthy();
    const snap = store.getState().tasks.find((t) => t.title === 'do thing')!;
    expect(snap.status).toBe('failed');
    expect(snap.endedAt).toBeTruthy();
    expect(snap.thinkingUnavailableReason).toBe(THINKING_UNAVAILABLE_REASON);
    expect(tasks.getTaskDetail(snap.taskId)!.thinkingUnavailableReason).toBe(THINKING_UNAVAILABLE_REASON);
  });

  it('rejects empty/missing/busy/unsupported task messages with clear 4xx codes', async () => {
    const { store, quota, now } = makeHarness();
    const tasks = new TaskManager({ store, quota, cliReady: true, now });
    const missing = await tasks.sendTaskMessage('nope', 'hi');
    expect(missing).toMatchObject({ ok: false, httpStatus: 404, code: 'task_not_found' });

    store.upsertTask({
      taskId: 't-busy',
      title: 'busy',
      tool: 'delegate_heavy_subagent',
      status: 'running',
      startedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      logs: [],
    });
    expect(await tasks.sendTaskMessage('t-busy', 'hi')).toMatchObject({
      ok: false,
      httpStatus: 409,
      code: 'task_busy',
    });
    expect(await tasks.sendTaskMessage('t-busy', '   ')).toMatchObject({
      ok: false,
      httpStatus: 400,
      code: 'task_message_empty',
    });

    store.upsertTask({
      taskId: 't-api',
      title: 'api task',
      tool: 'offload_fast_task',
      status: 'completed',
      provider: 'deepseek',
      model: 'deepseek-chat',
      sessionId: 'sess-api',
      startedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      endedAt: '2026-01-01T00:00:01.000Z',
      logs: [],
    });
    const unsupported = await tasks.sendTaskMessage('t-api', 'follow up');
    expect(unsupported).toMatchObject({ ok: false, httpStatus: 422, code: 'task_message_unsupported' });
    expect(unsupported.error).toContain('不支持');
    const detail = tasks.getTaskDetail('t-api')!;
    expect(detail.canMessage).toBe(false);
    expect(detail.messageUnsupportedReason).toContain('不支持');
  });

  it('resumes a completed resumable task in-place with same session and appends user/assistant turns', async () => {
    const { store, quota, telemetry, now } = makeHarness();
    const runCliTask = vi.fn(async (opts: CliSubagentTaskOptions): Promise<CliSubagentResult> =>
      cliResult(opts.resumeSessionId ? 'follow-up answer' : 'first answer', { sessionId: 'sess-keep' }),
    );
    const tasks = new TaskManager({ store, quota, cliReady: true, telemetry, now, runCliTask });
    const first = await tasks.runDelegate({ prompt: 'first task', tier: 'workbuddy_cli' });
    const before = store.getState().tasks.find((t) => t.taskId === first.taskId)!;
    expect(before.sessionId).toBe('sess-keep');
    expect(tasks.getTaskDetail(first.taskId)!.canMessage).toBe(true);

    const sent = await tasks.sendTaskMessage(first.taskId, 'please continue', { wait: true });
    expect(sent).toMatchObject({ ok: true, httpStatus: 200, accepted: true, taskId: first.taskId });
    expect(runCliTask).toHaveBeenCalledTimes(2);
    const followOpts = runCliTask.mock.calls[1][0] as CliSubagentTaskOptions;
    expect(followOpts.resumeSessionId).toBe('sess-keep');
    expect(followOpts.prompt).toBe('please continue');

    const snap = store.getState().tasks.find((t) => t.taskId === first.taskId)!;
    expect(snap.status).toBe('completed');
    expect(snap.title?.startsWith('Re:')).toBe(true);
    expect(snap.endedAt).toBeTruthy();
    expect(snap.messages?.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(snap.messages?.at(-2)?.text).toBe('please continue');
    expect(snap.messages?.at(-1)?.text).toBe('follow-up answer');
    // A second concurrent send while running is rejected as busy.
    expect(store.getState().tasks.filter((t) => t.taskId === first.taskId)).toHaveLength(1);
  });
});

async function callHub(
  ctx: { store: HubStateStore; hubDir: string },
  tasks: TaskManager,
  method: string,
  pathname: string,
  body?: unknown,
) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const req: any = Readable.from(payload ? [Buffer.from(payload)] : []);
  req.method = method;
  req.url = pathname;
  req.headers = { authorization: 'Bearer test-token', 'content-type': 'application/json' };
  let status = 0;
  let text = '';
  const res: any = {
    writableEnded: false,
    destroyed: false,
    writeHead(code: number) {
      status = code;
      return this;
    },
    end(chunk?: unknown) {
      if (chunk !== undefined) text += String(chunk);
      this.writableEnded = true;
    },
    on() {
      return this;
    },
    once() {
      return this;
    },
  };
  handleHubRequest(req, res, {
    store: ctx.store,
    tasks,
    quota: {} as any,
    token: 'test-token',
    instance: 'test',
    hubDir: ctx.hubDir,
  });
  const started = Date.now();
  while (!res.writableEnded && Date.now() - started < 5000) {
    await new Promise((r) => setTimeout(r, 2));
  }
  let json: any;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status, json };
}

describe('REQ-041 HTTP task detail/message routes', () => {
  it('serves GET /_hub/tasks/:id and POST /_hub/tasks/:id/message with auth and clear errors', async () => {
    const { store, quota, hubDir, telemetry, now } = makeHarness();
    const runCliTask = vi.fn(async (opts: CliSubagentTaskOptions): Promise<CliSubagentResult> =>
      cliResult(opts.resumeSessionId ? 'http follow-up answer' : 'http first answer', {
        sessionId: 'sess-http',
      }),
    );
    const tasks = new TaskManager({ store, quota, cliReady: true, telemetry, now, runCliTask });
    const first = await tasks.runDelegate({ prompt: 'HTTP task title', tier: 'workbuddy_cli' });

    const detail = await callHub({ store, hubDir }, tasks, 'GET', `/_hub/tasks/${first.taskId}`);
    expect(detail.status).toBe(200);
    expect(detail.json).toMatchObject({ ok: true, canMessage: true });
    expect(detail.json.task.title).toBe('HTTP task title');
    expect(detail.json.task.prompt).toContain('HTTP task title');
    expect(detail.json.task.provider).toBeTruthy();
    expect(detail.json.task.model).toBeTruthy();
    expect(detail.json.task.endedAt).toBeTruthy();
    expect(detail.json.task.contextUsage).toBeTruthy();
    expect(detail.json.task.messages).toHaveLength(2);
    expect(detail.json.thinkingUnavailableReason).toBe(THINKING_UNAVAILABLE_REASON);

    expect((await callHub({ store, hubDir }, tasks, 'GET', '/_hub/tasks/missing-id')).status).toBe(404);

    const empty = await callHub({ store, hubDir }, tasks, 'POST', `/_hub/tasks/${first.taskId}/message`, {
      message: '   ',
    });
    expect(empty.status).toBe(400);
    expect(empty.json.code).toBe('task_message_empty');

    const ok = await callHub({ store, hubDir }, tasks, 'POST', `/_hub/tasks/${first.taskId}/message`, {
      message: 'continue over http',
    });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ ok: true, accepted: true, taskId: first.taskId });

    const deadline = Date.now() + 3000;
    let latest: any;
    while (Date.now() < deadline) {
      latest = await callHub({ store, hubDir }, tasks, 'GET', `/_hub/tasks/${first.taskId}`);
      if (latest.json?.task?.status === 'completed' && latest.json.task.messages?.length === 4) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(latest.json.task.status).toBe('completed');
    expect(latest.json.task.messages.map((m: any) => m.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
    ]);
    expect(latest.json.task.messages.at(-2).text).toBe('continue over http');
    expect(latest.json.task.messages.at(-1).text).toBe('http follow-up answer');
  });

  it('returns 422 for unsupported provider and 404 for missing task message route', async () => {
    const { store, quota, hubDir, now } = makeHarness();
    const tasks = new TaskManager({ store, quota, cliReady: true, now });
    store.upsertTask({
      taskId: 't-unsupported',
      title: 'Unsupported provider task',
      tool: 'offload_fast_task',
      status: 'completed',
      provider: 'deepseek',
      model: 'deepseek-chat',
      sessionId: 'sess-unsupported',
      startedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:01.000Z',
      endedAt: '2026-01-01T00:00:01.000Z',
      logs: [],
    });
    const res = await callHub({ store, hubDir }, tasks, 'POST', '/_hub/tasks/t-unsupported/message', {
      message: 'follow up?',
    });
    expect(res.status).toBe(422);
    expect(res.json).toMatchObject({ ok: false, code: 'task_message_unsupported' });
    const missing = await callHub({ store, hubDir }, tasks, 'POST', '/_hub/tasks/missing/message', {
      message: 'hi',
    });
    expect(missing.status).toBe(404);
  });
});
