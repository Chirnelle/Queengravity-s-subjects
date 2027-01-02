import {
  HubPublicSnapshot,
  TaskChangedFileView,
  TaskDetailPayload,
  TaskSnapshot,
  esc,
} from './types';
import { taskTitle } from './taskDrawer';
import {
  computeTaskContextPct,
  renderContextRingSvg,
  renderStatusGlyph,
  toNativeSubagentRowItem,
} from './nativeSubagentRows';

export interface SubagentDetailPaneDeps {
  doc: Document;
  win: Window;
  fetchTaskDetail: (taskId: string) => Promise<TaskDetailPayload | null>;
  onSendMessage: (taskId: string, message: string) => Promise<{ ok?: boolean; error?: string } | null>;
  onAbortTask: (taskId: string) => Promise<void> | void;
  onStateChange?: () => void;
}

export interface SubagentDetailPaneController {
  open(taskId: string): void;
  close(): void;
  updateSnapshot(snapshot: HubPublicSnapshot | null): void;
  getOpenTaskId(): string | null;
  destroy(): void;
}

export function formatWorked(startedAt?: string, endedAt?: string): string {
  const start = startedAt ? Date.parse(startedAt) : NaN;
  if (!Number.isFinite(start)) return '';
  const parsedEnd = endedAt ? Date.parse(endedAt) : NaN;
  const end = Number.isFinite(parsedEnd) ? parsedEnd : Date.now();
  const total = Math.max(0, Math.floor((end - start) / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m > 0 ? `Worked for ${m}m ${s}s` : `Worked for ${s}s`;
}

export function formatInlineCode(text: string): string {
  const src = (text ?? '').replace(/\r\n/g, '\n');
  const parts = src.split('`');
  const html = parts.map((p, i) => (i % 2 === 1 ? `<code>${esc(p)}</code>` : esc(p))).join('');
  return html.replace(/\n/g, '<br>');
}

export function renderDiffHtml(diff: string): string {
  const rows = (diff ?? '').replace(/\r\n/g, '\n').split('\n').map((line) => {
    const cls = line.startsWith('@@')
      ? 'agy-sa-diff-hunk'
      : line.startsWith('+')
        ? 'agy-sa-diff-add'
        : line.startsWith('-')
          ? 'agy-sa-diff-del'
          : 'agy-sa-diff-ctx';
    return `<span class="agy-sa-diff-line ${cls}">${esc(line) || ' '}</span>`;
  });
  return `<div class="agy-sa-diff">${rows.join('')}</div>`;
}

export function createSubagentDetailPane(deps: SubagentDetailPaneDeps): SubagentDetailPaneController {
  const { doc, win } = deps;
  let openTaskId: string | null = null;
  let fullView = false;
  let showReview = false;
  let snapshot: HubPublicSnapshot | null = null;
  let detail: TaskDetailPayload | null = null;
  let sending = false;
  let sendError = '';
  let pollTimer: number | null = null;
  let paneEl: HTMLElement | null = null;

  const currentTask = (): TaskSnapshot | null =>
    detail?.task ?? snapshot?.state?.tasks?.find((t) => t.taskId === openTaskId) ?? null;
  const isActive = (t: TaskSnapshot | null): boolean =>
    !!t && (t.status === 'running' || t.status === 'queued');
  const clearPoll = (): void => {
    if (pollTimer !== null) {
      win.clearTimeout(pollTimer);
      pollTimer = null;
    }
  };

  const load = async (taskId: string): Promise<void> => {
    let payload: TaskDetailPayload | null = null;
    try {
      payload = await deps.fetchTaskDetail(taskId);
    } catch {
      payload = null;
    }
    if (openTaskId !== taskId) return;
    detail = payload;
    render();
    clearPoll();
    if (isActive(currentTask())) {
      pollTimer = win.setTimeout(() => {
        pollTimer = null;
        if (openTaskId) void load(openTaskId);
      }, 1500);
    }
  };

  const handleClick = (ev: Event): void => {
    const action = (ev.target as HTMLElement | null)?.closest?.('[data-agy-action]')?.getAttribute('data-agy-action');
    const taskId = openTaskId;
    if (!action || !taskId) return;
    if (action === 'close') return void close();
    if (action === 'full-view') {
      fullView = !fullView;
      paneEl?.classList.toggle('agy-sa-full', fullView);
      return render();
    }
    if (action === 'toggle-review') {
      showReview = !showReview;
      return render();
    }
    if (action === 'abort') {
      void (async () => {
        await deps.onAbortTask(taskId);
        deps.onStateChange?.();
        if (openTaskId === taskId) void load(taskId);
      })();
      return;
    }
    if (action === 'send') {
      const ta = paneEl?.querySelector('.agy-sa-pane-input') as HTMLTextAreaElement | null;
      const msg = (ta?.value ?? '').trim();
      if (!msg || sending) return;
      sending = true;
      sendError = '';
      render();
      void (async () => {
        let res: { ok?: boolean; error?: string } | null = null;
        try {
          res = await deps.onSendMessage(taskId, msg);
        } catch {
          res = { ok: false, error: 'Failed to send message' };
        }
        sending = false;
        if (res && res.ok === false) sendError = res.error || 'Failed to send message';
        else if (ta) ta.value = '';
        deps.onStateChange?.();
        if (openTaskId === taskId) void load(taskId);
      })();
    }
  };

  const handleChange = (ev: Event): void => {
    const el = ev.target as HTMLElement | null;
    if (!el || el.getAttribute('data-agy-role') !== 'task-switch') return;
    const next = (el as HTMLSelectElement).value;
    if (next && next !== openTaskId) open(next);
  };
  const ensurePane = (): HTMLElement => {
    if (paneEl) return paneEl;
    paneEl = doc.createElement('aside');
    paneEl.className = 'agy-sa-pane';
    paneEl.setAttribute('data-agy-subagent-pane', '1');
    paneEl.addEventListener('click', handleClick);
    paneEl.addEventListener('change', handleChange);
    doc.body.appendChild(paneEl);
    return paneEl;
  };
  function render(): void {
    if (!paneEl) return;
    const prevInput = (paneEl.querySelector('.agy-sa-pane-input') as HTMLTextAreaElement | null)?.value ?? '';
    const task = currentTask();
    if (!task) {
      paneEl.innerHTML =
        `<div class="agy-sa-pane-head"><span class="agy-sa-pane-title">Loading subagent…</span>` +
        `<button class="agy-sa-icon-btn" data-agy-action="close" type="button" aria-label="Close">×</button></div>`;
      return;
    }
    const row = toNativeSubagentRowItem(task);
    const pct = computeTaskContextPct(task);
    const running = isActive(task);
    const worked = formatWorked(task.startedAt, task.endedAt);
    const pool = snapshot?.state?.tasks?.length ? snapshot.state.tasks : [task];
    const list = pool.some((t) => t.taskId === task.taskId) ? pool : [task, ...pool];
    const options = list
      .map((t) => `<option value="${esc(t.taskId)}"${t.taskId === task.taskId ? ' selected' : ''}>${esc(taskTitle(t))}</option>`)
      .join('');
    const head =
      `<div class="agy-sa-pane-head">` +
      renderStatusGlyph(task.status) +
      `<span class="agy-sa-pane-title" title="${esc(taskTitle(task))}">${esc(taskTitle(task))}</span>` +
      `<button class="agy-sa-btn${fullView ? ' is-active' : ''}" data-agy-action="full-view" type="button">Full View</button>` +
      `<select class="agy-sa-task-switch" data-agy-role="task-switch" aria-label="Switch subagent task">${options}</select>` +
      `<button class="agy-sa-icon-btn" data-agy-action="close" type="button" aria-label="Close">×</button>` +
      `</div>`;
    const meta =
      `<div class="agy-sa-pane-meta"><span class="agy-sa-badge">${esc(row.badgeText)}</span>` +
      `<span class="agy-sa-ctx" title="Context usage">${renderContextRingSvg(pct)}<span>${pct === null ? '—' : `${pct}%`}</span></span>` +
      (worked ? `<span class="agy-sa-worked">${esc(worked)}</span>` : '') +
      `</div>`;
    const fold = (label: string, body: string, open = false): string =>
      `<details class="agy-sa-fold"${open ? ' open' : ''}><summary>${esc(label)}</summary><div class="agy-sa-fold-body">${formatInlineCode(body)}</div></details>`;
    const prompt = task.prompt || detail?.task?.prompt || '';
    const thinking = task.thinking || detail?.task?.thinking || detail?.thinkingUnavailableReason || task.thinkingUnavailableReason || '';
    const logs = (task.logs ?? []).join('\n');
    const folds =
      (prompt ? fold('Parent Message', prompt, true) : '') +
      fold('Thinking', thinking || 'No reasoning captured.') +
      fold(`Logs (${task.logs?.length ?? 0})`, logs || 'No logs yet.');
    const msgs = detail?.task?.messages ?? task.messages ?? [];
    const msgHtml = msgs.length
      ? msgs
          .map(
            (m) =>
              `<div class="agy-sa-msg is-${m.role}"><span class="agy-sa-msg-role">${esc(m.role)}</span>` +
              `<div class="agy-sa-msg-text">${formatInlineCode(m.text)}</div></div>`,
          )
          .join('')
      : '<div class="agy-sa-msgs-empty">No messages yet.</div>';
    const files: TaskChangedFileView[] = detail?.changedFiles ?? task.changedFiles ?? [];
    const ins = files.reduce((n, f) => n + (f.insertions || 0), 0);
    const del = files.reduce((n, f) => n + (f.deletions || 0), 0);
    const fileRows = files
      .map(
        (f) =>
          `<div class="agy-sa-file-row"><span class="agy-sa-file-path">${esc(f.path)}</span>` +
          `<span class="agy-sa-file-stat"><span class="agy-sa-ins">+${f.insertions || 0}</span> <span class="agy-sa-del">-${f.deletions || 0}</span></span></div>` +
          (showReview && f.diff ? renderDiffHtml(f.diff) : ''),
      )
      .join('');
    const filesCard =
      `<div class="agy-sa-files-card"><div class="agy-sa-files-head"><span>Changed Files (${files.length})</span>` +
      `<span class="agy-sa-file-stat"><span class="agy-sa-ins">+${ins}</span> <span class="agy-sa-del">-${del}</span></span>` +
      `<button class="agy-sa-btn${showReview ? ' is-active' : ''}" data-agy-action="toggle-review" type="button">Review Diff</button></div>` +
      (fileRows || '<div class="agy-sa-files-empty">No file changes.</div>') +
      `</div>`;
    const body =
      `<div class="agy-sa-pane-body">${folds}<div class="agy-sa-pane-msgs">${msgHtml}</div>${filesCard}</div>`;
    const canMsg = detail?.canMessage !== false && !sending;
    const foot =
      `<div class="agy-sa-pane-foot">` +
      (sendError ? `<div class="agy-sa-send-error">${esc(sendError)}</div>` : '') +
      `<textarea class="agy-sa-pane-input" placeholder="Message subagent..."${canMsg ? '' : ' disabled'}>${esc(prevInput)}</textarea>` +
      `<button class="agy-sa-btn agy-sa-send" data-agy-action="send" type="button"${canMsg ? '' : ' disabled'}>${sending ? 'Sending…' : 'Send'}</button>` +
      (running ? `<button class="agy-sa-btn agy-sa-btn-danger" data-agy-action="abort" type="button">Stop</button>` : '') +
      `</div>`;
    paneEl.innerHTML = head + meta + body + foot;
  }

  function open(taskId: string): void {
    clearPoll();
    openTaskId = taskId;
    detail = null;
    sendError = '';
    ensurePane();
    paneEl?.classList.toggle('agy-sa-full', fullView);
    render();
    void load(taskId);
  }
  function close(): void {
    clearPoll();
    paneEl?.removeEventListener('click', handleClick);
    paneEl?.removeEventListener('change', handleChange);
    paneEl?.remove();
    paneEl = null;
    openTaskId = null;
    detail = null;
    sendError = '';
    deps.onStateChange?.();
  }
  const updateSnapshot = (next: HubPublicSnapshot | null): void => {
    snapshot = next;
    if (paneEl && openTaskId) render();
  };
  return {
    open,
    close,
    updateSnapshot,
    getOpenTaskId: () => openTaskId,
    destroy(): void {
      close();
      snapshot = null;
    },
  };
}
