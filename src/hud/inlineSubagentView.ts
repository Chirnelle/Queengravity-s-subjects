/**
 * Inline Thinking-Stream Subagent View (Scheme B).
 *
 * Non-destructively augments Antigravity's conversation / thinking timeline
 * whenever a `subagent-hub` MCP tool step (`offload_fast_task`,
 * `delegate_heavy_subagent`, `submit_and_wait`, `swarm_control`) appears,
 * rendering a native-style collapsible subagent card right alongside the step.
 *
 * React-safe: never mutates children or attributes of React-managed host nodes.
 * Bindings are tracked in a WeakMap and mounted as sibling elements that are
 * automatically cleaned up when the host step unmounts or on `destroy()`.
 */
import {
  HubPublicSnapshot,
  OrchestratorRunSummary,
  TaskDetailPayload,
  TaskSnapshot,
  esc,
  providerDisplayLabel,
  shortName,
} from './types';
import { taskStatusLabel, taskTitle } from './taskDrawer';

export interface InlineSubagentViewDeps {
  doc: Document;
  win: Window;
  ipc?: {
    invoke?: (channel: string, ...args: unknown[]) => Promise<unknown>;
  };
  onOpenTaskDetail?: (taskId: string) => void;
  onAbortTask?: (taskId: string) => Promise<void> | void;
  now?: () => number;
  debounceMs?: number;
}

export interface InlineSubagentViewController {
  updateSnapshot(snapshot: HubPublicSnapshot | null): void;
  scanNow(): void;
  destroy(): void;
}

type MatchedToolKind =
  | 'offload_fast_task'
  | 'delegate_heavy_subagent'
  | 'submit_and_wait'
  | 'swarm_control';

interface StepMatchHint {
  tool: MatchedToolKind;
  taskId?: string;
  runId?: string;
  summaryHint?: string;
}

interface ResolvedBinding {
  key: string;
  kind: 'task' | 'orchestrator';
  tool: MatchedToolKind;
  task?: TaskSnapshot;
  run?: OrchestratorRunSummary;
}

interface MountedEntry {
  host: Element;
  card: HTMLElement;
  key: string;
  lastSig: string;
}

const CONVERSATION_ROOT_SELECTOR =
  '[data-testid="conversation-view"], [data-testid="autoscroll-viewport"], [role="log"]';
const IGNORED_ANCESTOR_SELECTOR =
  '.agy-hub-root, #agy-deepseek-hud, #agy-deepseek-popover, [data-agy-inline-subagent]';
const SUBAGENT_TOOL_RE =
  /\b(?:mcp_subagent-hub_)?(offload_fast_task|delegate_heavy_subagent|submit_and_wait|swarm_control)\b/i;
const SUBAGENT_META_TASK_RE = /\[subagent_meta:[^\]]*task_id=["']([^"']+)["']/i;
const TASK_ID_INLINE_RE = /\btask_id["'\s:=]+([a-z0-9_-]{6,64})/i;
const RUN_ID_INLINE_RE = /\brun_id["'\s:=]+([a-z0-9_-]{6,64})/i;
const MAX_STEP_TEXT_LEN = 2400;
const DEFAULT_DEBOUNCE_MS = 150;

function extractFiberHint(el: Element): StepMatchHint | null {
  try {
    const rec = el as unknown as Record<string, unknown>;
    const key = Object.keys(rec).find(
      (k) => k.startsWith('__reactFiber') || k.startsWith('__reactProps') || k.startsWith('__reactInternalInstance'),
    );
    if (!key) return null;
    let node = rec[key] as Record<string, unknown> | null | undefined;
    for (let depth = 0; depth < 4 && node && typeof node === 'object'; depth += 1) {
      const props = (node.memoizedProps ?? node) as Record<string, unknown> | undefined;
      if (props && typeof props === 'object') {
        const rawTool =
          (typeof props.toolName === 'string' && props.toolName) ||
          (typeof props.name === 'string' && props.name) ||
          (typeof props.tool === 'string' && props.tool) ||
          '';
        const m = rawTool.match(SUBAGENT_TOOL_RE);
        if (m) {
          const tool = m[1].toLowerCase() as MatchedToolKind;
          const summaryHint =
            (typeof props.toolSummary === 'string' && props.toolSummary.trim()) ||
            (typeof props.summary === 'string' && props.summary.trim()) ||
            undefined;
          const taskId = typeof props.taskId === 'string' && props.taskId.trim() ? props.taskId.trim() : undefined;
          const runId = typeof props.runId === 'string' && props.runId.trim() ? props.runId.trim() : undefined;
          return { tool, taskId, runId, summaryHint };
        }
      }
      node = node.return as Record<string, unknown> | null | undefined;
    }
  } catch {
    /* ignore restricted fiber access */
  }
  return null;
}

function extractTextHint(text: string): StepMatchHint | null {
  const m = text.match(SUBAGENT_TOOL_RE);
  if (!m) return null;
  const tool = m[1].toLowerCase() as MatchedToolKind;
  const metaMatch = text.match(SUBAGENT_META_TASK_RE) ?? text.match(TASK_ID_INLINE_RE);
  const runMatch = text.match(RUN_ID_INLINE_RE);
  return {
    tool,
    taskId: metaMatch?.[1],
    runId: runMatch?.[1],
  };
}

function findStepCandidates(root: Element): Array<{ el: Element; hint: StepMatchHint }> {
  const out: Array<{ el: Element; hint: StepMatchHint }> = [];
  const seen = new Set<Element>();
  const all = root.querySelectorAll('div, section, article, li, details');
  for (let i = 0; i < all.length; i += 1) {
    const el = all[i];
    if (el.closest?.(IGNORED_ANCESTOR_SELECTOR)) continue;
    const text = (el.textContent || '').trim();
    if (!text || text.length > MAX_STEP_TEXT_LEN) continue;
    const hint = extractFiberHint(el) ?? extractTextHint(text);
    if (!hint) continue;
    // Prefer the innermost matching step container so we never attach to an outer wrapper.
    let hasMatchingChild = false;
    for (let j = i + 1; j < all.length; j += 1) {
      const candidate = all[j];
      if (!el.contains(candidate)) break;
      if (candidate.closest?.(IGNORED_ANCESTOR_SELECTOR)) continue;
      const cText = (candidate.textContent || '').trim();
      if (cText && cText.length <= MAX_STEP_TEXT_LEN && (extractFiberHint(candidate) || extractTextHint(cText))) {
        hasMatchingChild = true;
        break;
      }
    }
    if (hasMatchingChild) continue;
    if (!seen.has(el)) {
      seen.add(el);
      out.push({ el, hint });
    }
  }
  return out;
}

function formatElapsed(startedAt: string | number | undefined, endedAt: string | number | undefined, nowMs: number): string {
  const startMs = typeof startedAt === 'number' ? startedAt : startedAt ? Date.parse(startedAt) : NaN;
  if (!Number.isFinite(startMs)) return '';
  const endMs =
    typeof endedAt === 'number'
      ? endedAt
      : endedAt
        ? Date.parse(endedAt)
        : nowMs;
  const sec = Math.max(0, Math.floor(((Number.isFinite(endMs) ? endMs : nowMs) - startMs) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m ${String(rem).padStart(2, '0')}s`;
}

function lastThinkingSnippet(thinking: string | undefined): string {
  if (!thinking) return '';
  const lines = thinking
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return '';
  const last = lines[lines.length - 1];
  return last.length > 96 ? `${last.slice(0, 95)}…` : last;
}

function isTaskActive(status: string | undefined): boolean {
  return status === 'running' || status === 'queued';
}

function statusDotClass(status: string | undefined): string {
  switch (status) {
    case 'running':
    case 'queued':
      return 'agy-inline-dot--running';
    case 'completed':
    case 'done':
    case 'ALL_DONE':
      return 'agy-inline-dot--done';
    case 'failed':
    case 'FAILED':
    case 'ESCALATED':
      return 'agy-inline-dot--failed';
    default:
      return 'agy-inline-dot--muted';
  }
}

function toolBadgeLabel(tool: MatchedToolKind): string {
  if (tool === 'submit_and_wait') return 'DAG';
  if (tool === 'swarm_control') return 'Swarm';
  return 'Subagent';
}

export function createInlineSubagentView(deps: InlineSubagentViewDeps): InlineSubagentViewController {
  const { doc, win, ipc, onOpenTaskDetail, onAbortTask } = deps;
  const nowFn = deps.now ?? (() => Date.now());
  const debounceMs = Math.max(20, deps.debounceMs ?? DEFAULT_DEBOUNCE_MS);

  let snapshot: HubPublicSnapshot | null = null;
  let stopped = false;
  let observer: MutationObserver | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;

  const mountedByHost = new WeakMap<Element, MountedEntry>();
  const mountedEntries = new Set<MountedEntry>();
  const expandedKeys = new Set<string>();
  const detailCache = new Map<string, TaskDetailPayload>();
  const detailLoading = new Set<string>();

  function collectTasks(snap: HubPublicSnapshot | null): TaskSnapshot[] {
    if (!snap) return [];
    const list: TaskSnapshot[] = [];
    const seen = new Set<string>();
    const push = (t: TaskSnapshot | undefined) => {
      if (!t || !t.taskId || seen.has(t.taskId)) return;
      seen.add(t.taskId);
      list.push(t);
    };
    const rawTasks = (snap as unknown as { tasks?: TaskSnapshot[] }).tasks;
    if (Array.isArray(rawTasks)) {
      for (const t of rawTasks) push(t);
    }
    const recentTasks = (snap as unknown as { recentTasks?: TaskSnapshot[] }).recentTasks;
    if (Array.isArray(recentTasks)) {
      for (const t of recentTasks) push(t);
    }
    return list;
  }

  function resolveBinding(
    hostEl: Element,
    hint: StepMatchHint,
    tasks: TaskSnapshot[],
    runs: OrchestratorRunSummary[],
    claimedTaskIds: Set<string>,
    claimedRunIds: Set<string>,
  ): ResolvedBinding | null {
    if (hint.tool === 'submit_and_wait') {
      const exactRun = hint.runId ? runs.find((r) => r.runId === hint.runId) : undefined;
      const fallbackRun =
        exactRun ??
        runs.find((r) => !r.done && !claimedRunIds.has(r.runId)) ??
        runs.find((r) => !claimedRunIds.has(r.runId));
      if (!fallbackRun) return null;
      claimedRunIds.add(fallbackRun.runId);
      return {
        key: `run:${fallbackRun.runId}`,
        kind: 'orchestrator',
        tool: hint.tool,
        run: fallbackRun,
      };
    }

    if (hint.taskId) {
      const exact = tasks.find((t) => t.taskId === hint.taskId);
      if (exact) {
        claimedTaskIds.add(exact.taskId);
        return { key: `task:${exact.taskId}`, kind: 'task', tool: hint.tool, task: exact };
      }
    }

    const hostText = (hostEl.textContent || '').toLowerCase();
    const summaryLower = (hint.summaryHint || '').toLowerCase();

    for (const task of tasks) {
      if (claimedTaskIds.has(task.taskId)) continue;
      const titleLower = taskTitle(task).toLowerCase();
      if (titleLower && titleLower !== 'untitled task') {
        if ((summaryLower && (summaryLower.includes(titleLower) || titleLower.includes(summaryLower))) || hostText.includes(titleLower)) {
          claimedTaskIds.add(task.taskId);
          return { key: `task:${task.taskId}`, kind: 'task', tool: hint.tool, task };
        }
      }
    }

    // Fallback: match active/most-recent task of the same MCP tool.
    const sameToolActive = tasks.find(
      (t) => !claimedTaskIds.has(t.taskId) && t.tool === hint.tool && isTaskActive(t.status),
    );
    if (sameToolActive) {
      claimedTaskIds.add(sameToolActive.taskId);
      return { key: `task:${sameToolActive.taskId}`, kind: 'task', tool: hint.tool, task: sameToolActive };
    }
    const sameToolAny = tasks.find((t) => !claimedTaskIds.has(t.taskId) && t.tool === hint.tool);
    if (sameToolAny) {
      claimedTaskIds.add(sameToolAny.taskId);
      return { key: `task:${sameToolAny.taskId}`, kind: 'task', tool: hint.tool, task: sameToolAny };
    }
    return null;
  }

  async function ensureTaskDetail(taskId: string): Promise<void> {
    if (stopped || !ipc?.invoke || detailLoading.has(taskId)) return;
    detailLoading.add(taskId);
    try {
      const res = (await ipc.invoke('hub:get-task', taskId)) as TaskDetailPayload | null | undefined;
      if (res && typeof res === 'object' && res.task) {
        detailCache.set(taskId, res);
      }
    } catch {
      /* best-effort detail hydration */
    } finally {
      detailLoading.delete(taskId);
      if (!stopped) scanNow();
    }
  }

  function renderCardHtml(binding: ResolvedBinding, expanded: boolean): string {
    const nowMs = nowFn();
    if (binding.kind === 'orchestrator' && binding.run) {
      const run = binding.run;
      const elapsed = formatElapsed(run.createdAt, run.done ? run.updatedAt : undefined, nowMs);
      const pct = run.tasks.total > 0 ? Math.round((run.tasks.done / run.tasks.total) * 100) : 0;
      const statusCls = statusDotClass(run.done ? (run.tasks.failed > 0 ? 'failed' : 'done') : 'running');
      const header =
        `<button type="button" class="agy-inline-head" data-agy-inline-action="toggle" aria-expanded="${expanded ? 'true' : 'false'}">` +
        `<span class="agy-inline-dot ${statusCls}"></span>` +
        `<span class="agy-inline-badge">${esc(toolBadgeLabel(binding.tool))}</span>` +
        `<span class="agy-inline-title">Orchestrator Run · ${run.tasks.done}/${run.tasks.total} done</span>` +
        (run.tasks.running > 0 ? `<span class="agy-inline-pill">${run.tasks.running} running</span>` : '') +
        (elapsed ? `<span class="agy-inline-elapsed">${esc(elapsed)}</span>` : '') +
        `<span class="agy-inline-chevron">${expanded ? '▾' : '▸'}</span>` +
        `</button>`;
      if (!expanded) return header;
      const body =
        `<div class="agy-inline-body">` +
        `<div class="agy-inline-progress"><div class="agy-inline-progress-bar" style="width:${pct}%"></div></div>` +
        `<div class="agy-inline-meta-row">` +
        `<span>Status: <b>${esc(run.status)}</b></span>` +
        `<span>Done: ${run.tasks.done}/${run.tasks.total}</span>` +
        (run.tasks.failed > 0 ? `<span>Failed: ${run.tasks.failed}</span>` : '') +
        (run.tasks.escalated > 0 ? `<span>Escalated: ${run.tasks.escalated}</span>` : '') +
        `</div>` +
        `</div>`;
      return header + body;
    }

    const baseTask = binding.task!;
    const detail = detailCache.get(baseTask.taskId);
    const task = detail?.task ?? baseTask;
    const title = taskTitle(task);
    const providerLabel = task.provider ? providerDisplayLabel(task.provider) : '';
    const modelLabel = task.model ? shortName(task.model, 24) : '';
    const routePill = [providerLabel, modelLabel].filter(Boolean).join(' · ');
    const thinking = typeof task.thinking === 'string' ? task.thinking.trim() : '';
    const snippet = lastThinkingSnippet(thinking) || taskStatusLabel(task.status);
    const elapsed = formatElapsed(task.startedAt, task.endedAt, nowMs);
    const active = isTaskActive(task.status);
    const statusCls = statusDotClass(task.status);

    const header =
      `<button type="button" class="agy-inline-head" data-agy-inline-action="toggle" aria-expanded="${expanded ? 'true' : 'false'}">` +
      `<span class="agy-inline-dot ${statusCls}"></span>` +
      `<span class="agy-inline-badge">${esc(toolBadgeLabel(binding.tool))}</span>` +
      `<span class="agy-inline-title">${esc(title)}</span>` +
      (routePill ? `<span class="agy-inline-pill">${esc(routePill)}</span>` : '') +
      `<span class="agy-inline-snippet">${esc(snippet)}</span>` +
      (elapsed ? `<span class="agy-inline-elapsed">${esc(elapsed)}</span>` : '') +
      `<span class="agy-inline-chevron">${expanded ? '▾' : '▸'}</span>` +
      `</button>`;

    if (!expanded) return header;

    const isLoading = detailLoading.has(baseTask.taskId);
    const thinkingBlock = thinking
      ? `<pre class="agy-inline-thinking">${esc(thinking.length > 2000 ? `…${thinking.slice(-2000)}` : thinking)}</pre>`
      : `<div class="agy-inline-empty">${isLoading ? 'Loading subagent thinking…' : 'Thinking process not returned by this provider'}</div>`;

    const rawMessages = Array.isArray(task.messages) ? task.messages : [];
    const recentMessages = rawMessages.slice(-6);
    const messagesBlock =
      recentMessages.length > 0
        ? `<div class="agy-inline-messages">` +
          recentMessages
            .map((m) => {
              const role = typeof m.role === 'string' ? m.role : 'assistant';
              const text = typeof m.text === 'string' ? m.text.trim() : '';
              const clipped = text.length > 240 ? `${text.slice(0, 239)}…` : text;
              return (
                `<div class="agy-inline-msg">` +
                `<span class="agy-inline-msg-role">${esc(role)}</span>` +
                `<span class="agy-inline-msg-text">${esc(clipped)}</span>` +
                `</div>`
              );
            })
            .join('') +
          `</div>`
        : '';

    const actions =
      `<div class="agy-inline-actions">` +
      (onOpenTaskDetail
        ? `<button type="button" class="agy-inline-btn" data-agy-inline-action="details" data-agy-task-id="${esc(baseTask.taskId)}">Details</button>`
        : '') +
      (active && onAbortTask
        ? `<button type="button" class="agy-inline-btn agy-inline-btn--danger" data-agy-inline-action="abort" data-agy-task-id="${esc(baseTask.taskId)}">Stop</button>`
        : '') +
      `</div>`;

    return header + `<div class="agy-inline-body">${thinkingBlock}${messagesBlock}${actions}</div>`;
  }

  function computeSig(binding: ResolvedBinding, expanded: boolean): string {
    if (binding.kind === 'orchestrator' && binding.run) {
      const r = binding.run;
      return `run|${r.runId}|${r.status}|${r.done ? 1 : 0}|${r.tasks.done}/${r.tasks.total}|${r.tasks.running}|${r.tasks.failed}|${expanded ? 1 : 0}`;
    }
    const t = binding.task!;
    const detail = detailCache.get(t.taskId);
    const thinkingLen = (detail?.task?.thinking ?? t.thinking ?? '').length;
    const msgCount = (detail?.task?.messages ?? t.messages ?? []).length;
    const loading = detailLoading.has(t.taskId) ? 1 : 0;
    return `task|${t.taskId}|${t.status}|${t.updatedAt}|${t.provider ?? ''}|${t.model ?? ''}|${thinkingLen}|${msgCount}|${loading}|${expanded ? 1 : 0}`;
  }

  function bindCardEvents(card: HTMLElement, binding: ResolvedBinding): void {
    card.onclick = (ev: MouseEvent) => {
      const target = ev.target as HTMLElement | null;
      const btn = target?.closest?.('[data-agy-inline-action]') as HTMLElement | null;
      if (!btn) return;
      ev.stopPropagation();
      const action = btn.getAttribute('data-agy-inline-action');
      if (action === 'toggle') {
        if (expandedKeys.has(binding.key)) {
          expandedKeys.delete(binding.key);
        } else {
          expandedKeys.add(binding.key);
          if (binding.kind === 'task' && binding.task && !binding.task.thinking && !detailCache.has(binding.task.taskId)) {
            void ensureTaskDetail(binding.task.taskId);
          }
        }
        scanNow();
      } else if (action === 'details' && binding.task && onOpenTaskDetail) {
        onOpenTaskDetail(binding.task.taskId);
      } else if (action === 'abort' && binding.task && onAbortTask) {
        void onAbortTask(binding.task.taskId);
      }
    };
  }

  function cleanupOrphans(): void {
    for (const entry of [...mountedEntries]) {
      if (!entry.host.isConnected) {
        entry.card.remove();
        mountedByHost.delete(entry.host);
        mountedEntries.delete(entry);
      }
    }
  }

  function scanNow(): void {
    if (stopped) return;
    cleanupOrphans();
    const tasks = collectTasks(snapshot);
    const runs =
      (snapshot as unknown as { orchestrator?: { runs?: OrchestratorRunSummary[] } } | null)?.orchestrator?.runs ?? [];
    if (tasks.length === 0 && runs.length === 0) return;

    const roots = Array.from(doc.querySelectorAll(CONVERSATION_ROOT_SELECTOR));
    if (roots.length === 0) return;
    ensureObserver(roots[0]);

    const claimedTaskIds = new Set<string>();
    const claimedRunIds = new Set<string>();

    for (const root of roots) {
      if (root.closest?.(IGNORED_ANCESTOR_SELECTOR)) continue;
      const candidates = findStepCandidates(root);
      for (const { el, hint } of candidates) {
        const binding = resolveBinding(el, hint, tasks, runs, claimedTaskIds, claimedRunIds);
        if (!binding) continue;
        const expanded = expandedKeys.has(binding.key);
        const sig = computeSig(binding, expanded);
        let entry = mountedByHost.get(el);
        if (!entry) {
          const card = doc.createElement('div');
          card.className = 'agy-inline-subagent';
          card.setAttribute('data-agy-inline-subagent', '1');
          card.setAttribute('data-agy-inline-key', binding.key);
          if (binding.task) card.setAttribute('data-agy-task-id', binding.task.taskId);
          el.after(card);
          entry = { host: el, card, key: binding.key, lastSig: '' };
          mountedByHost.set(el, entry);
          mountedEntries.add(entry);
        }
        if (entry.lastSig !== sig) {
          entry.key = binding.key;
          entry.lastSig = sig;
          entry.card.setAttribute('data-agy-inline-key', binding.key);
          entry.card.innerHTML = renderCardHtml(binding, expanded);
        }
        bindCardEvents(entry.card, binding);
      }
    }
  }

  function scheduleScan(): void {
    if (stopped) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      scanNow();
    }, debounceMs);
  }

  let observedRoot: Element | null = null;

  function ensureObserver(root: Element): void {
    if (stopped || observedRoot === root) return;
    const MO = (win as unknown as { MutationObserver?: typeof MutationObserver }).MutationObserver;
    if (typeof MO !== 'function') return;
    try {
      observer?.disconnect();
    } catch {
      /* ignore */
    }
    observer = new MO((records) => {
      for (const rec of records) {
        const target = rec.target as Element | null;
        if (target?.closest?.(IGNORED_ANCESTOR_SELECTOR)) continue;
        scheduleScan();
        return;
      }
    });
    observer.observe(root, { childList: true, subtree: true });
    observedRoot = root;
  }

  return {
    updateSnapshot(next: HubPublicSnapshot | null): void {
      snapshot = next;
      if (!stopped) scanNow();
    },
    scanNow,
    destroy(): void {
      stopped = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = undefined;
      try {
        observer?.disconnect();
      } catch {
        /* ignore disconnect error */
      }
      observer = null;
      observedRoot = null;
      for (const entry of [...mountedEntries]) {
        entry.card.remove();
        mountedByHost.delete(entry.host);
        mountedEntries.delete(entry);
      }
      expandedKeys.clear();
      detailCache.clear();
      detailLoading.clear();
    },
  };
}
