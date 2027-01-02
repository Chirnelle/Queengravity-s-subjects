import { describe, it, expect, vi, afterEach } from 'vitest';
import { JSDOM } from 'jsdom';
import { createInlineSubagentView } from '../hud/inlineSubagentView';
import type { HubPublicSnapshot, OrchestratorRunSummary, TaskSnapshot } from '../hud/types';

function makeSnapshot(overrides: {
  tasks?: TaskSnapshot[];
  orchestratorRuns?: OrchestratorRunSummary[];
} = {}): HubPublicSnapshot {
  return {
    state: {} as HubPublicSnapshot['state'],
    providers: [],
    quotas: [],
    tasks: overrides.tasks ?? [],
    orchestrator: overrides.orchestratorRuns
      ? {
          generatedAt: Date.now(),
          totalRuns: overrides.orchestratorRuns.length,
          activeRuns: overrides.orchestratorRuns.filter((r) => !r.done).length,
          runs: overrides.orchestratorRuns,
        }
      : undefined,
  } as unknown as HubPublicSnapshot;
}

describe('hud inlineSubagentView (Scheme B)', () => {
  let dom: JSDOM | null = null;

  afterEach(() => {
    dom?.window.close();
    dom = null;
  });

  it('mounts a React-safe sibling card for delegate_heavy_subagent matched by [subagent_meta: task_id]', () => {
    dom = new JSDOM(`
      <main data-testid="conversation-view">
        <div class="thought-group">
          <div class="tool-step" id="step-1">
            <span>Ran delegate_heavy_subagent</span>
            <code>[subagent_meta: task_id="task-abc-123" | provider="workbuddy-cn"]</code>
          </div>
        </div>
      </main>
    `);
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;

    const view = createInlineSubagentView({
      doc,
      win,
      now: () => Date.parse('2026-12-26T12:00:30Z'),
    });

    view.updateSnapshot(
      makeSnapshot({
        tasks: [
          {
            taskId: 'task-abc-123',
            title: 'Refactor auth helper',
            tool: 'delegate_heavy_subagent',
            status: 'running',
            provider: 'workbuddy-cn',
            model: 'Hy4 flash',
            startedAt: '2026-12-26T12:00:00Z',
            updatedAt: '2026-12-26T12:00:25Z',
            thinking: 'Step 1: inspect auth.ts\nStep 2: patch token refresh',
          },
        ],
      }),
    );

    const step = doc.getElementById('step-1')!;
    // Host children untouched
    expect(step.querySelector('[data-agy-inline-subagent]')).toBeNull();
    // Sibling card mounted right after step
    const card = step.nextElementSibling as HTMLElement | null;
    expect(card?.getAttribute('data-agy-inline-subagent')).toBe('1');
    expect(card?.getAttribute('data-agy-task-id')).toBe('task-abc-123');
    expect(card?.textContent).toContain('Refactor auth helper');
    expect(card?.textContent).toContain('Step 2: patch token refresh');
    expect(card?.textContent).toContain('30s');

    // Idempotent on repeated updates
    view.updateSnapshot(
      makeSnapshot({
        tasks: [
          {
            taskId: 'task-abc-123',
            title: 'Refactor auth helper',
            tool: 'delegate_heavy_subagent',
            status: 'running',
            provider: 'workbuddy-cn',
            model: 'Hy4 flash',
            startedAt: '2026-12-26T12:00:00Z',
            updatedAt: '2026-12-26T12:00:25Z',
            thinking: 'Step 1: inspect auth.ts\nStep 2: patch token refresh',
          },
        ],
      }),
    );
    expect(doc.querySelectorAll('[data-agy-inline-subagent]').length).toBe(1);

    view.destroy();
    expect(doc.querySelectorAll('[data-agy-inline-subagent]').length).toBe(0);
  });

  it('expands to lazy-load thinking via hub:get-task and triggers Details/Stop callbacks', async () => {
    dom = new JSDOM(`
      <main data-testid="conversation-view">
        <div class="tool-step" id="step-2">offload_fast_task: Summarize logs</div>
      </main>
    `);
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const onOpenTaskDetail = vi.fn();
    const onAbortTask = vi.fn();
    const invoke = vi.fn(async (ch: string, id: string) => {
      if (ch === 'hub:get-task' && id === 'task-fast-9') {
        return {
          task: {
            taskId: 'task-fast-9',
            title: 'Summarize logs',
            tool: 'offload_fast_task',
            status: 'running',
            provider: 'google_gemini',
            model: 'gemini-2.5-flash',
            startedAt: '2026-12-26T12:00:00Z',
            updatedAt: '2026-12-26T12:00:10Z',
            thinking: 'Scanning error lines in main.log',
            messages: [
              { role: 'assistant', text: 'Found 3 timeout errors in main.log', at: '2026-12-26T12:00:10Z' },
            ],
          },
        };
      }
      return null;
    });

    const view = createInlineSubagentView({
      doc,
      win,
      ipc: { invoke },
      onOpenTaskDetail,
      onAbortTask,
      now: () => Date.parse('2026-12-26T12:00:12Z'),
    });

    view.updateSnapshot(
      makeSnapshot({
        tasks: [
          {
            taskId: 'task-fast-9',
            title: 'Summarize logs',
            tool: 'offload_fast_task',
            status: 'running',
            provider: 'google_gemini',
            model: 'gemini-2.5-flash',
            startedAt: '2026-12-26T12:00:00Z',
            updatedAt: '2026-12-26T12:00:10Z',
          },
        ],
      }),
    );

    const card = doc.querySelector<HTMLElement>('[data-agy-inline-subagent]')!;
    expect(card.querySelector('.agy-inline-body')).toBeNull();

    // Expand
    card.querySelector<HTMLButtonElement>('[data-agy-inline-action="toggle"]')!.click();
    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('hub:get-task', 'task-fast-9');
      expect(card.textContent).toContain('Scanning error lines in main.log');
      expect(card.textContent).toContain('Found 3 timeout errors in main.log');
    });

    // Click Details & Stop
    card.querySelector<HTMLButtonElement>('[data-agy-inline-action="details"]')!.click();
    card.querySelector<HTMLButtonElement>('[data-agy-inline-action="abort"]')!.click();
    expect(onOpenTaskDetail).toHaveBeenCalledWith('task-fast-9');
    expect(onAbortTask).toHaveBeenCalledWith('task-fast-9');

    view.destroy();
  });

  it('renders Orchestrator DAG progress for submit_and_wait and cleans up orphaned cards', () => {
    dom = new JSDOM(`
      <main data-testid="conversation-view">
        <div class="tool-step" id="dag-step">submit_and_wait run_id="run-42"</div>
      </main>
    `);
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;

    const view = createInlineSubagentView({
      doc,
      win,
      now: () => 20_000,
    });

    view.updateSnapshot(
      makeSnapshot({
        orchestratorRuns: [
          {
            runId: 'run-42',
            status: 'RUNNING',
            done: false,
            createdAt: 5_000,
            updatedAt: 19_000,
            stats: {
              total: 4,
              done: 2,
              escalated: 0,
              skipped: 0,
              workerSwitches: 0,
              logicFailures: 0,
              reviewRejects: 0,
              workerFaults: 0,
              mainWakeups: 1,
              rpcRounds: 2,
              bytesReturnedToMain: 1024,
              savedTokensEst: 500,
            },
            tasks: {
              total: 4,
              pending: 1,
              ready: 0,
              running: 1,
              done: 2,
              failed: 0,
              skipped: 0,
              canceled: 0,
              escalated: 0,
            },
            workers: [],
          },
        ],
      }),
    );

    const card = doc.querySelector<HTMLElement>('[data-agy-inline-subagent]')!;
    expect(card.textContent).toContain('DAG');
    expect(card.textContent).toContain('2/4 done');
    expect(card.textContent).toContain('1 running');

    // Remove host step -> orphan cleanup on next scan
    doc.getElementById('dag-step')!.remove();
    view.scanNow();
    expect(doc.querySelectorAll('[data-agy-inline-subagent]').length).toBe(0);

    view.destroy();
  });

  it('matches collapsed toolSummary rows (Tier 2) even without [data-testid="conversation-view"] via composer fallback', () => {
    dom = new JSDOM(`
      <div class="chat-shell">
        <div class="messages-scroll">
          <div class="thinking-step" id="collapsed-step">Executed Audit routingPlan and guard hook</div>
        </div>
        <div data-testid="agent-input-box"><textarea></textarea></div>
      </div>
    `);
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;

    const view = createInlineSubagentView({
      doc,
      win,
      now: () => Date.parse('2026-12-27T13:00:20Z'),
    });

    view.updateSnapshot(
      makeSnapshot({
        tasks: [
          {
            taskId: 'task-tier2-1',
            title: 'Audit routingPlan and guard hook',
            tool: 'offload_fast_task',
            status: 'completed',
            provider: 'qoder-cn',
            model: 'DeepSeek-Flash',
            startedAt: '2026-12-27T13:00:00Z',
            endedAt: '2026-12-27T13:00:15Z',
            updatedAt: '2026-12-27T13:00:15Z',
          },
        ],
      }),
    );

    const step = doc.getElementById('collapsed-step')!;
    const card = step.nextElementSibling as HTMLElement | null;
    expect(card?.getAttribute('data-agy-inline-subagent')).toBe('1');
    expect(card?.getAttribute('data-agy-inline-tier')).toBe('2');
    expect(card?.getAttribute('data-agy-task-id')).toBe('task-tier2-1');
    expect(card?.textContent).toContain('Audit routingPlan and guard hook');

    view.destroy();
  });

  it('anchors running tasks to latest thinking block (Tier 3), lingers on completion, and deduplicates once Tier 2 matches', () => {
    dom = new JSDOM(`
      <div class="chat-shell">
        <div class="messages-scroll" id="scroll">
          <div class="worked-header" id="worked-1">Worked for 12s</div>
        </div>
        <div data-testid="agent-input-box"><textarea></textarea></div>
      </div>
    `);
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    let nowMs = Date.parse('2026-12-27T13:05:10Z');

    const view = createInlineSubagentView({
      doc,
      win,
      now: () => nowMs,
    });

    view.updateSnapshot(
      makeSnapshot({
        tasks: [
          {
            taskId: 'task-live-7',
            title: 'Analyze inline thinking DOM',
            tool: 'delegate_heavy_subagent',
            status: 'running',
            provider: 'workbuddy-cn',
            model: 'Hy4 flash',
            startedAt: '2026-12-27T13:05:00Z',
            updatedAt: '2026-12-27T13:05:09Z',
            thinking: 'Inspecting composer-relative root',
          },
        ],
      }),
    );

    const worked = doc.getElementById('worked-1')!;
    const liveCard = worked.nextElementSibling as HTMLElement | null;
    expect(liveCard?.getAttribute('data-agy-inline-live')).toBe('1');
    expect(liveCard?.getAttribute('data-agy-inline-tier')).toBe('3');
    expect(liveCard?.textContent).toContain('Subagent Tasks');
    liveCard?.querySelector<HTMLElement>('[data-agy-sa-toggle-group]')?.click();
    expect(liveCard?.textContent).toContain('Analyze inline thinking DOM');
    expect(liveCard?.textContent).toContain('WorkBuddy CN · Hy4 flash');

    // Completes -> still lingers on Tier 3 within 3 minutes
    nowMs = Date.parse('2026-12-27T13:05:25Z');
    view.updateSnapshot(
      makeSnapshot({
        tasks: [
          {
            taskId: 'task-live-7',
            title: 'Analyze inline thinking DOM',
            tool: 'delegate_heavy_subagent',
            status: 'completed',
            provider: 'workbuddy-cn',
            model: 'Hy4 flash',
            startedAt: '2026-12-27T13:05:00Z',
            endedAt: '2026-12-27T13:05:20Z',
            updatedAt: '2026-12-27T13:05:20Z',
          },
        ],
      }),
    );
    expect(doc.querySelectorAll('[data-agy-task-id="task-live-7"]').length).toBe(1);

    // Once exact step row appears, Tier 2 binds and removes the Tier 3 live duplicate
    const stepRow = doc.createElement('div');
    stepRow.textContent = 'Executed Analyze inline thinking DOM';
    doc.getElementById('scroll')!.appendChild(stepRow);
    view.scanNow();
    const cards = doc.querySelectorAll<HTMLElement>('[data-agy-task-id="task-live-7"]');
    expect(cards.length).toBe(1);
    expect(cards[0].getAttribute('data-agy-inline-tier')).toBe('2');

    view.destroy();
  });

  it('matches nested React Fiber step.mcpTool props up to depth 10', () => {
    dom = new JSDOM(`
      <main data-testid="conversation-view">
        <div class="opaque-step" id="fiber-step">Running helper step</div>
      </main>
    `);
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const stepEl = doc.getElementById('fiber-step')! as unknown as Record<string, unknown>;
    stepEl.__reactFiber$test = {
      memoizedProps: {},
      return: {
        memoizedProps: {
          step: {
            mcpTool: {
              toolName: 'mcp_subagent-hub_offload_fast_task',
              taskId: 'task-fiber-88',
            },
          },
        },
      },
    };

    const view = createInlineSubagentView({ doc, win, now: () => 50_000 });
    view.updateSnapshot(
      makeSnapshot({
        tasks: [
          {
            taskId: 'task-fiber-88',
            title: 'Fiber matched task',
            tool: 'offload_fast_task',
            status: 'completed',
            provider: 'google_ai_studio',
            model: 'gemini-3.1-flash-lite',
            startedAt: 40_000,
            endedAt: 45_000,
            updatedAt: 45_000,
          },
        ],
      }),
    );

    const card = doc.getElementById('fiber-step')!.nextElementSibling as HTMLElement | null;
    expect(card?.getAttribute('data-agy-inline-tier')).toBe('1');
    expect(card?.getAttribute('data-agy-task-id')).toBe('task-fiber-88');

    view.destroy();
  });

  it('renders Antigravity-native row markup: spinner while running, check icon when done, no legacy dot/badge', () => {
    dom = new JSDOM(`
      <main data-testid="conversation-view">
        <div class="tool-step" id="native-step">Ran delegate_heavy_subagent</div>
      </main>
    `);
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const nowMs = Date.parse('2026-12-28T09:00:20Z');
    const view = createInlineSubagentView({ doc, win, now: () => nowMs });
    const baseTask = {
      taskId: 'task-native-1',
      title: 'Native row markup check',
      tool: 'delegate_heavy_subagent' as const,
      provider: 'workbuddy-cn',
      model: 'Hy4 flash',
      startedAt: '2026-12-28T09:00:00Z',
      updatedAt: '2026-12-28T09:00:19Z',
    };

    view.updateSnapshot(makeSnapshot({ tasks: [{ ...baseTask, status: 'running' }] }));

    const card = doc.getElementById('native-step')!.nextElementSibling as HTMLElement;
    const head = card.querySelector<HTMLElement>('.agy-inline-head')!;
    expect(head.getAttribute('data-status')).toBe('running');
    expect(head.querySelector('.agy-inline-icon--running svg.agy-inline-spinner')).not.toBeNull();
    expect(head.querySelector('.agy-inline-chevron svg')).not.toBeNull();
    expect(card.querySelector('.agy-inline-dot')).toBeNull();
    expect(card.querySelector('.agy-inline-badge')).toBeNull();

    view.updateSnapshot(
      makeSnapshot({
        tasks: [{ ...baseTask, status: 'completed', endedAt: '2026-12-28T09:00:18Z', updatedAt: '2026-12-28T09:00:18Z' }],
      }),
    );

    const headDone = card.querySelector<HTMLElement>('.agy-inline-head')!;
    expect(headDone.getAttribute('data-status')).toBe('done');
    expect(headDone.querySelector('.agy-inline-icon--done svg')).not.toBeNull();
    expect(headDone.querySelector('.agy-inline-spinner')).toBeNull();

    view.destroy();
  });
});
