import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import {
  TASK_THINKING_UNAVAILABLE,
  formatTaskTime,
  renderTaskDrawer,
  taskTitle,
} from '../hud/taskDrawer';
import { createFloatingHub } from '../hud/floatingHub';
import { providerDisplayLabel, type HubPublicSnapshot, type TaskSnapshot } from '../hud/types';

const NOW = Date.parse('2026-12-15T12:00:00.000Z');

function makeTask(overrides: Partial<TaskSnapshot> & { taskId: string }): TaskSnapshot {
  return {
    taskId: overrides.taskId,
    title: 'Summarize the release notes',
    tool: 'delegate_heavy_subagent',
    status: 'completed',
    provider: 'deepseek',
    model: 'deepseek-chat',
    startedAt: new Date(NOW - 40_000).toISOString(),
    updatedAt: new Date(NOW - 30_000).toISOString(),
    endedAt: new Date(NOW - 30_000).toISOString(),
    tokens: { input: 1200, output: 300 },
    logs: ['step one', 'step two'],
    ...overrides,
  };
}

function makeSnapshot(tasks: TaskSnapshot[]): HubPublicSnapshot {
  return {
    version: 1,
    cliReady: true,
    providers: [
      {
        id: 'deepseek',
        label: 'DeepSeek',
        driver: 'api_agent',
        quota_driver: 'balance_api',
        configured: true,
        models: [{ id: 'deepseek-chat' }],
        thinkingKinds: 'field',
        category: 'official',
      },
    ],
    tiers: {},
    activeSubagents: [],
    state: {
      version: 1,
      updatedAt: new Date(NOW - 1000).toISOString(),
      routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
      deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
      workbuddy: {} as never,
      providerSettings: {},
      cooldowns: {},
      quotas: {},
      tasks,
      ui: { pinnedSlots: [] },
    },
  } as unknown as HubPublicSnapshot;
}

const MOCK_STATS = {
  success: true,
  configured: true,
  balance: null,
  lastRequest: null,
  session: {
    inputTokens: 0,
    outputTokens: 0,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    requests: 0,
  },
  today: {
    inputTokens: 0,
    outputTokens: 0,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    requests: 0,
  },
};

describe('REQ-041 HUD task list rows', () => {
  it('derives a concise title from explicit title or prompt, never the raw taskId', () => {
    expect(taskTitle({ taskId: 't-1', title: 'Explicit title' } as never)).toBe('Explicit title');
    expect(taskTitle({ taskId: 't-1', prompt: '\n## Fix the **build**\nmore detail' } as never)).toBe(
      'Fix the build',
    );
    expect(taskTitle({ taskId: 't-1', prompt: 'x'.repeat(80) } as never)).toHaveLength(60);
    expect(taskTitle({ taskId: 't-1' } as never)).toBe('未命名任务');
    expect(taskTitle({ taskId: 't-1', title: 't-1' } as never)).toBe('未命名任务');
  });

  it('renders title as primary label with provider/model/status/ended time and task-open attributes', () => {
    const task = makeTask({ taskId: 'task-abc-123' });
    const html = renderTaskDrawer(makeSnapshot([task]), NOW);
    const dom = new JSDOM(`<div>${html}</div>`);
    const row = dom.window.document.querySelector('[data-agy-hub-task="task-abc-123"]')!;
    expect(row).toBeTruthy();
    expect(row.getAttribute('data-agy-hub-control')).toBe('task-open');
    expect(row.getAttribute('data-agy-hub-value')).toBe('task-abc-123');
    expect(row.querySelector('.agy-hub-task-title')!.textContent).toBe('Summarize the release notes');
    expect(row.querySelector('.agy-hub-task-title')!.textContent).not.toBe('task-abc-123');
    expect(html).toContain('DeepSeek');
    expect(html).toContain('deepseek-chat');
    expect(html).toContain('已完成 (completed)');
    expect(html).toContain(`结束 ${formatTaskTime(task.endedAt)}`);
  });

  it('renders legacy tasks safely and escapes dynamic text', () => {
    const task = makeTask({
      taskId: 'legacy-1',
      title: undefined,
      prompt: '<img src=x onerror=alert(1)>',
      provider: 'trae-cn',
      model: 'trae-<b>',
      endedAt: undefined,
      updatedAt: new Date(NOW - 10_000).toISOString(),
      logs: ['<script>alert(2)</script>'],
    });
    const html = renderTaskDrawer(makeSnapshot([task]), NOW);
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<script>alert(2)');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('Trae CN');
    expect(html).toContain('结束 ');
    expect(html).not.toContain('data-agy-hub-control="abort"');
    expect(providerDisplayLabel('qoder-cn')).toBe('Qoder CN');
    expect(providerDisplayLabel('workbuddy-intl')).toBe('WorkBuddy INTL');
    expect(providerDisplayLabel(undefined)).toBe('未知供应商');
  });

  it('clicking an inner Abort button in a row does not open the detail panel', async () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
    const win = dom.window as unknown as Window & typeof globalThis & Record<string, unknown>;
    if (!win.matchMedia) {
      win.matchMedia = (() => ({
        matches: false,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      })) as unknown as typeof win.matchMedia;
    }
    Object.defineProperty(dom.window.document, 'hidden', { configurable: true, get: () => false });
    const snap = makeSnapshot([
      makeTask({ taskId: 'run-1', title: 'Running job', status: 'running', endedAt: undefined }),
    ]);
    const ipc = {
      invoke: vi.fn(async (channel: string) => {
        if (channel === 'hub:get-state') return snap;
        if (channel === 'deepseek:get-stats') return MOCK_STATS;
        return { success: true };
      }),
      on: vi.fn(),
      send: vi.fn(),
      removeListener: vi.fn(),
    };
    const hub = createFloatingHub({
      ipc: ipc as never,
      document: dom.window.document,
      window: win as unknown as Window & typeof globalThis,
    });
    try {
      hub.setStats(MOCK_STATS as never);
      hub.setSnapshot(snap);
      const badge = dom.window.document.getElementById('agy-deepseek-hud')!;
      badge.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
      const popover = hub.popover!;
      popover
        .querySelector<HTMLElement>('[data-agy-hub-task="run-1"] [data-agy-hub-control="abort"]')!
        .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
      expect(ipc.invoke).toHaveBeenCalledWith('hub:abort-task', 'run-1');
      expect(ipc.invoke).not.toHaveBeenCalledWith('hub:get-task', expect.anything());
    } finally {
      hub.destroy();
      dom.window.close();
    }
  });
});

describe('REQ-041 task detail panel rendering', () => {
  const detailTask = makeTask({
    taskId: 'task-7',
    title: 'Analyze logs',
    prompt: 'Please analyze <b>logs</b> and summarize.',
    thinking: 'Reasoning: compare timestamps first.',
    contextUsage: { usedTokens: 4000, limitTokens: 16000, inputTokens: 3000, outputTokens: 1000 },
    messages: [
      { role: 'user', text: 'hi <script>', at: new Date(NOW - 20_000).toISOString() },
      { role: 'assistant', text: 'done & dusted', at: new Date(NOW - 15_000).toISOString() },
    ],
  });

  it('shows prompt, context usage, thinking, messages, logs and send controls', () => {
    const html = renderTaskDrawer(makeSnapshot([detailTask]), NOW, undefined, {
      taskId: 'task-7',
      detail: { task: detailTask, canMessage: true, thinkingUnavailableReason: '' },
    });
    expect(html).toContain('Please analyze &lt;b&gt;logs&lt;/b&gt; and summarize.');
    expect(html).toContain('4k');
    expect(html).toContain('16k');
    expect(html).toContain('25%');
    expect(html).toContain('Reasoning: compare timestamps first.');
    expect(html).toContain('hi &lt;script&gt;');
    expect(html).toContain('done &amp; dusted');
    expect(html).toContain('step two');
    expect(html).toContain('data-agy-hub-input="task-message"');
    expect(html).toContain('data-agy-hub-control="task-send"');
    expect(html).not.toMatch(/data-agy-hub-control="task-send"[^>]*disabled/);
    expect(html).toContain('data-agy-hub-control="task-close"');
  });

  it('shows explicit thinking-unavailable note and unknown context instead of fabricating', () => {
    const task = makeTask({ taskId: 'task-8', thinking: undefined, contextUsage: undefined, logs: [] });
    const html = renderTaskDrawer(makeSnapshot([task]), NOW, undefined, {
      taskId: 'task-8',
      detail: { task, canMessage: false, messageUnsupportedReason: '该供应商不支持会话恢复（resume），无法发送后续消息。' },
    });
    expect(html).toContain(TASK_THINKING_UNAVAILABLE);
    expect(html).toContain('上下文占用：未知（--）');
    expect(html).toContain('该供应商不支持会话恢复');
    expect(html).toMatch(/data-agy-hub-control="task-send"[^>]*disabled/);
  });

  it('shows force-stop for active tasks in detail', () => {
    const task = makeTask({ taskId: 'run-2', title: 'Active job', status: 'running', endedAt: undefined });
    const html = renderTaskDrawer(makeSnapshot([task]), NOW, undefined, {
      taskId: 'run-2',
      detail: { task, canMessage: false, messageUnsupportedReason: '任务正在运行，当前供应商不支持实时干预；请先强制停止任务。' },
    });
    const dom = new JSDOM(`<div>${html}</div>`);
    const detail = dom.window.document.querySelector('[data-agy-hub-task-detail="run-2"]')!;
    expect(detail.querySelector('[data-agy-hub-control="abort"][data-agy-hub-value="run-2"]')!.textContent).toContain(
      '强制停止',
    );
  });
});

describe('REQ-041 floatingHub task detail interaction', () => {
  it('opens detail, sends a message, closes via Esc, and shows errors', async () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
    const win = dom.window as unknown as Window & typeof globalThis & Record<string, unknown>;
    if (!win.matchMedia) {
      win.matchMedia = (() => ({
        matches: false,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      })) as unknown as typeof win.matchMedia;
    }
    Object.defineProperty(dom.window.document, 'hidden', { configurable: true, get: () => false });
    const snap = makeSnapshot([makeTask({ taskId: 'task-5', title: 'Analyze logs', logs: [] })]);
    let detailTask = makeTask({
      taskId: 'task-5',
      title: 'Analyze logs',
      prompt: 'original prompt',
      thinking: 'step by step',
      contextUsage: { usedTokens: 1000, limitTokens: 4000 },
      messages: [],
      logs: [],
    });
    let sendResponse: any = { ok: true, accepted: true, taskId: 'task-5' };
    const ipc = {
      invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
        if (channel === 'hub:get-state') return snap;
        if (channel === 'deepseek:get-stats') return MOCK_STATS;
        if (channel === 'hub:get-task') {
          return { success: true, task: detailTask, canMessage: true, thinkingUnavailableReason: '' };
        }
        if (channel === 'hub:send-task-message') {
          if (sendResponse.ok) {
            detailTask = {
              ...detailTask,
              messages: [
                ...(detailTask.messages ?? []),
                { role: 'user', text: String(args[1] ?? ''), at: new Date(NOW).toISOString() },
              ],
            };
          }
          return sendResponse;
        }
        return { success: true };
      }),
      on: vi.fn(),
      send: vi.fn(),
      removeListener: vi.fn(),
    };
    const hub = createFloatingHub({
      ipc: ipc as never,
      document: dom.window.document,
      window: win as unknown as Window & typeof globalThis,
    });
    try {
      hub.setStats(MOCK_STATS as never);
      hub.setSnapshot(snap);
      const badge = dom.window.document.getElementById('agy-deepseek-hud')!;
      badge.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
      const popover = hub.popover!;
      popover
        .querySelector<HTMLElement>('[data-agy-hub-control="task-open"][data-agy-hub-value="task-5"]')!
        .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 30));
      expect(ipc.invoke).toHaveBeenCalledWith('hub:get-task', 'task-5');
      expect(popover.textContent).toContain('original prompt');
      expect(popover.textContent).toContain('step by step');
      expect(popover.querySelector('[data-agy-hub-task-detail="task-5"]')).toBeTruthy();

      const textarea = popover.querySelector<HTMLTextAreaElement>('textarea[data-agy-hub-input="task-message"]')!;
      textarea.value = 'follow up';
      textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      popover
        .querySelector<HTMLElement>('[data-agy-hub-control="task-send"][data-agy-hub-value="task-5"]')!
        .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));
      expect(ipc.invoke).toHaveBeenCalledWith('hub:send-task-message', 'task-5', 'follow up');
      expect(popover.textContent).toContain('follow up');

      // Error response is surfaced in the detail panel.
      sendResponse = { ok: false, error: '任务正在运行，不支持实时干预。' };
      const textarea2 = popover.querySelector<HTMLTextAreaElement>('textarea[data-agy-hub-input="task-message"]')!;
      textarea2.value = 'another';
      textarea2.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      popover
        .querySelector<HTMLElement>('[data-agy-hub-control="task-send"][data-agy-hub-value="task-5"]')!
        .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));
      expect(popover.textContent).toContain('任务正在运行，不支持实时干预。');

      // Esc closes the detail panel.
      dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
      expect(popover.querySelector('[data-agy-hub-task-detail="task-5"]')).toBeNull();
    } finally {
      hub.destroy();
      dom.window.close();
    }
  });
});
