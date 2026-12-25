import {
  HubPublicSnapshot,
  SubagentActivity,
  TaskDetailPayload,
  TaskMessageView,
  TaskSnapshot,
  esc,
  formatTokens,
  normalizeHudWorkbuddySourceId,
  providerDisplayLabel,
  providerIcon,
  shortName,
} from './types';

/** Contract v1 §F — legacy `workbuddy` aliases to `workbuddy-cn`; INTL stays isolated. */
function providerIdsAliasMatch(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  if (a === b) return true;
  const sourceA = normalizeHudWorkbuddySourceId(a);
  const sourceB = normalizeHudWorkbuddySourceId(b);
  return sourceA !== null && sourceB !== null && sourceA === sourceB;
}

function providerMatchesFilter(value: unknown, filter: string | undefined): boolean {
  if (!filter) return true;
  if (value === filter) return true;
  return providerIdsAliasMatch(value, filter);
}

export const RECENT_TASK_LIMIT = 5;

export const TASK_THINKING_UNAVAILABLE = 'Thinking process not returned by this provider';

/** HUD state for the task detail overlay; preserved across popover rerenders. */
export interface TaskDetailUiState {
  taskId: string;
  loading?: boolean;
  detail?: TaskDetailPayload;
  error?: string;
  sendBusy?: boolean;
  sendError?: string;
  sendNotice?: string;
  draft?: string;
}

export function taskTitle(task: Partial<TaskSnapshot> | null | undefined): string {
  if (!task) return 'Untitled task';
  const explicit = typeof task.title === 'string' ? task.title.trim() : '';
  if (explicit && explicit !== task.taskId) return explicit;
  const prompt = typeof task.prompt === 'string' ? task.prompt : '';
  for (const rawLine of prompt.split(/\r?\n/)) {
    const line = rawLine
      .replace(/^\s*(?:#{1,6}|>|[-*+]|\d+[.)])\s+/, '')
      .replace(/[*_`~]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (line) return line.length > 60 ? `${line.slice(0, 59)}…` : line;
  }
  const model = shortName(task.model, 24);
  return model ? `${model} task` : 'Untitled task';
}

export function taskStatusLabel(status: TaskSnapshot['status'] | string | undefined): string {
  switch (status) {
    case 'running':
      return 'Running (running)';
    case 'queued':
      return 'Queued (queued)';
    case 'completed':
      return 'Completed (completed)';
    case 'failed':
      return 'Failed (failed)';
    case 'aborted':
      return 'Aborted (aborted)';
    case 'interrupted':
      return 'Interrupted (interrupted)';
    default:
      return String(status || 'Unknown');
  }
}

/** Format an ISO timestamp as local `MM-DD HH:mm:ss`; empty/invalid -> ''. */
export function formatTaskTime(iso: string | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  const ms = date.getTime();
  if (!Number.isFinite(ms)) return '';
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
    date.getMinutes(),
  )}:${pad(date.getSeconds())}`;
}

function boundedLines(lines: unknown, limit = 20): string {
  if (!Array.isArray(lines)) return '';
  return lines
    .slice(-limit)
    .map((line) => String(line ?? ''))
    .join('\n');
}

/** Contract UI v3.6 §2 — format saved tokens for the subtle compaction history pill. */
export function formatCompactedSavedTokens(savedTokensEst: number | undefined): string {
  const n =
    typeof savedTokensEst === 'number' && Number.isFinite(savedTokensEst) && savedTokensEst > 0
      ? savedTokensEst
      : 0;
  const k = n / 1000;
  const text = k >= 10 ? String(Math.round(k)) : k.toFixed(1).replace(/\.0$/, '');
  return `~${text}k`;
}

/** Contract UI v3.6 §2 — subtle gray pill `Compressed ×N · saves ~Xk` for compacted runs. */
export function renderCompactionBadge(
  run: { compactionCount?: number; savedTokensEst?: number } | null | undefined,
): string {
  if (!run) return '';
  const raw = Number(run.compactionCount ?? 0);
  if (!Number.isFinite(raw) || raw <= 0) return '';
  const count = Math.floor(raw);
  const saved = formatCompactedSavedTokens(run.savedTokensEst);
  return (
    `<span class="agy-hub-compaction-badge" data-agy-compaction-count="${esc(String(count))}" ` +
    `title="Context compacted \u00d7${count} \u00b7 saved ${esc(saved)} tokens">` +
    `Compressed \u00d7${esc(String(count))} \u00b7 saves ${esc(saved)}</span>`
  );
}

/** Aggregate compaction metrics for a provider's task history rows. */
export function providerCompactionSummary(
  snapshot: HubPublicSnapshot | null,
  providerId: string,
): { compactionCount: number; savedTokensEst: number } | null {
  const tasks = snapshot?.state?.tasks ?? [];
  let count = 0;
  let saved = 0;
  for (const task of tasks) {
    if (!task || (task.provider !== providerId && !providerIdsAliasMatch(task.provider, providerId))) continue;
    const c = Number(task.compactionCount ?? 0);
    if (!Number.isFinite(c) || c <= 0) continue;
    count += Math.floor(c);
    const s = Number(task.savedTokensEst ?? 0);
    if (Number.isFinite(s) && s > 0) saved += Math.floor(s);
  }
  return count > 0 ? { compactionCount: count, savedTokensEst: saved } : null;
}

export function activeTasks(snapshot: HubPublicSnapshot | null, providerId?: string): TaskSnapshot[] {
  const filter = providerId && providerId !== 'overview' ? providerId : undefined;
  return (snapshot?.state.tasks ?? []).filter(
    (t) => (t.status === 'running' || t.status === 'queued') && providerMatchesFilter(t.provider, filter),
  );
}

export function recentTasks(snapshot: HubPublicSnapshot | null, providerId?: string): TaskSnapshot[] {
  const filter = providerId && providerId !== 'overview' ? providerId : undefined;
  const tasks = snapshot?.state.tasks ?? [];
  return tasks
    .filter((t) => t.status !== 'running' && t.status !== 'queued' && providerMatchesFilter(t.provider, filter))
    .slice(-RECENT_TASK_LIMIT)
    .reverse();
}

function statusIcon(status: TaskSnapshot['status']): string {
  switch (status) {
    case 'running':
      return '\u{1F535}';
    case 'queued':
      return '\u23F3';
    case 'completed':
      return '\u2705';
    case 'failed':
      return '\u274C';
    case 'aborted':
      return '\u26D4';
    case 'interrupted':
      return '\u26A0';
    default:
      return '\u2022';
  }
}

function activityStatusIcon(status: SubagentActivity['status']): string {
  switch (status) {
    case 'running':
      return '\u{1F535}';
    case 'waiting':
      return '\u23F3';
    case 'completed':
      return '\u2705';
    case 'failed':
      return '\u274C';
    case 'aborted':
      return '\u26D4';
    case 'recovered':
      return '\u267B';
    default:
      return '\u2022';
  }
}

function taskTimeText(task: TaskSnapshot, now: number): string {
  if (task.status === 'running' || task.status === 'queued') {
    const started = Date.parse(task.startedAt || '');
    if (!Number.isFinite(started)) return task.startedAt ? `Started ${formatTaskTime(task.startedAt)}` : '';
    const age = Math.max(0, Math.round((now - started) / 1000));
    return age ? `${age}s` : '';
  }
  const ended = formatTaskTime(task.endedAt || task.updatedAt || task.startedAt);
  return ended ? `Ended ${ended}` : 'End time unknown';
}

function contextCompactText(task: TaskSnapshot): string {
  const ctx = task.contextUsage;
  if (!ctx) return '';
  const parts: string[] = [];
  if (typeof ctx.usedTokens === 'number' && Number.isFinite(ctx.usedTokens)) {
    parts.push(`ctx ${formatTokens(ctx.usedTokens)}${typeof ctx.limitTokens === 'number' && Number.isFinite(ctx.limitTokens) ? `/${formatTokens(ctx.limitTokens)}` : ''}`);
  }
  const pct =
    typeof ctx.pct === 'number' && Number.isFinite(ctx.pct)
      ? ctx.pct
      : typeof ctx.usedTokens === 'number' && typeof ctx.limitTokens === 'number' && ctx.limitTokens > 0
        ? (ctx.usedTokens / ctx.limitTokens) * 100
        : undefined;
  if (pct !== undefined) parts.push(`${Math.round(Math.min(100, Math.max(0, pct)))}%`);
  return parts.join(' ');
}

function taskHtml(task: TaskSnapshot, now: number): string {
  const tokens = task.tokens
    ? `in ${formatTokens(task.tokens.input)} \u00b7 out ${formatTokens(task.tokens.output)}`
    : '';
  const spent = task.spent ?? (task.spentCredits !== undefined ? `${task.spentCredits} cr` : '');
  const logs = boundedLines(task.logs);
  const abortable = task.status === 'running' || task.status === 'queued';
  const recoverable = task.status === 'failed' || task.status === 'aborted' || task.status === 'interrupted';
  const title = taskTitle(task);
  const providerLabel = providerDisplayLabel(task.provider);
  const providerGlyph = providerIcon(task.provider || '');
  const model = task.model ? shortName(task.model, 24) : 'Unknown model';
  const time = taskTimeText(task, now);
  const ctx = contextCompactText(task);
  const meta = [task.tier, spent, tokens, ctx, time].filter(Boolean).join(' \u00b7 ');
  const compactionBadge = renderCompactionBadge(task);
  return (
    `<div class="agy-hub-task agy-hub-task--clickable" role="button" tabindex="0" ` +
    `data-agy-hub-task="${esc(task.taskId)}" data-agy-hub-status="${esc(task.status)}" ` +
    `data-agy-hub-control="task-open" data-agy-hub-value="${esc(task.taskId)}" ` +
    `title="Click to view task details \u00b7 ID: ${esc(task.taskId)}">` +
    `<div class="agy-hub-task-head">` +
    `<span>${statusIcon(task.status)}</span>` +
    `<span class="agy-hub-task-title">${esc(title)}</span>` +
    `<span class="agy-hub-task-status">${esc(taskStatusLabel(task.status))}</span>` +
    (abortable
      ? `<button type="button" class="agy-hub-abort" data-agy-hub-control="abort" data-agy-hub-value="${esc(
          task.taskId,
        )}">Abort</button>`
      : '') +
    (recoverable
      ? `<button type="button" class="agy-hub-recover" data-agy-hub-control="recover-activity" data-agy-hub-value="${esc(
          task.taskId,
        )}">Recover</button>`
      : '') +
    `</div>` +
    `<div class="agy-hub-provider-meta agy-hub-task-provider">` +
    `<span class="agy-hub-task-provider-label">${esc(providerGlyph)} ${esc(providerLabel)}</span>` +
    ` \u00b7 <span class="agy-hub-task-model">${esc(model)}</span>` +
    `</div>` +
    (meta || compactionBadge
      ? `<div class="agy-hub-provider-meta">${esc(meta)}${compactionBadge ? ` ${compactionBadge}` : ''}</div>`
      : '') +
    (task.error ? `<div class="agy-hub-provider-meta">\u26A0 ${esc(task.error)}</div>` : '') +
    (logs ? `<div class="agy-hub-task-logs">${esc(logs)}</div>` : '') +
    `</div>`
  );
}

function activityHtml(activity: SubagentActivity, now: number, hasTask = false): string {
  const active = activity.status === 'running' || activity.status === 'waiting';
  const recoverable =
    !!activity.anomaly || activity.status === 'failed' || activity.status === 'aborted';
  const speed =
    activity.tokensPerSec !== undefined && Number.isFinite(activity.tokensPerSec)
      ? `${activity.tokensPerSec.toFixed(1)} tok/s`
      : '';
  const context =
    activity.contextUsagePct !== undefined && Number.isFinite(activity.contextUsagePct)
      ? `ctx ${Math.round(activity.contextUsagePct)}%`
      : '';
  const tokens = `in ${formatTokens(activity.inputTokens)} \u00b7 out ${formatTokens(activity.outputTokens)}`;
  const age = Math.max(0, Math.round((now - activity.startedAt) / 1000));
  const providerLabel = providerDisplayLabel(activity.providerId);
  const meta = [
    activity.source,
    `${providerIcon(activity.providerId || '')} ${providerLabel}`,
    shortName(activity.modelId, 24),
    speed,
    context,
    tokens,
    age ? `${age}s` : '',
  ]
    .filter(Boolean)
    .join(' \u00b7 ');
  const anomaly = activity.anomaly
    ? `<div class="agy-hub-provider-meta">\u26A0 ${esc(activity.anomaly.kind)}: ${esc(
        activity.anomaly.message,
      )}</div>`
    : '';
  return (
    `<div class="agy-hub-task${hasTask ? ' agy-hub-task--clickable' : ''}" data-agy-hub-activity="${esc(
      activity.id,
    )}" data-agy-hub-status="${esc(activity.status)}"` +
    (hasTask
      ? ` role="button" tabindex="0" data-agy-hub-control="task-open" data-agy-hub-value="${esc(activity.id)}"`
      : '') +
    `>` +
    `<div class="agy-hub-task-head">` +
    `<span>${activityStatusIcon(activity.status)}</span>` +
    `<span class="agy-hub-task-title">${esc(providerLabel)} \u00b7 ${esc(shortName(activity.modelId, 22) || 'Unknown model')}</span>` +
    `<span class="agy-hub-task-status">${esc(activity.status)}</span>` +
    (active
      ? `<button type="button" class="agy-hub-abort" data-agy-hub-control="abort-activity" data-agy-hub-value="${esc(
          activity.id,
        )}">Abort</button>`
      : '') +
    (recoverable
      ? `<button type="button" class="agy-hub-recover" data-agy-hub-control="recover-activity" data-agy-hub-value="${esc(
          activity.id,
        )}">Recover</button>`
      : '') +
    `</div>` +
    `<div class="agy-hub-provider-meta">${esc(meta)}</div>` +
    anomaly +
    `</div>`
  );
}

function renderMessages(messages: TaskMessageView[] | undefined): string {
  if (!Array.isArray(messages) || messages.length === 0) {
    return `<div class="agy-hub-task-detail-empty">No messages yet</div>`;
  }
  return (
    `<div class="agy-hub-task-messages">` +
    messages
      .map((msg) => {
        const role = msg?.role === 'assistant' ? 'Assistant' : 'User';
        const at = formatTaskTime(msg?.at);
        const truncated = msg?.truncated ? ' (truncated)' : '';
        return (
          `<div class="agy-hub-task-message agy-hub-task-message--${msg?.role === 'assistant' ? 'assistant' : 'user'}">` +
          `<div class="agy-hub-task-message-head">${esc(role)}${at ? ` \u00b7 ${esc(at)}` : ''}${esc(truncated)}</div>` +
          `<div class="agy-hub-task-message-text">${esc(msg?.text ?? '')}</div>` +
          `</div>`
        );
      })
      .join('') +
    `</div>`
  );
}

function renderContextUsage(task: TaskSnapshot): string {
  const ctx = task.contextUsage;
  const parts: string[] = [];
  const num = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
  if (!ctx) return `<div class="agy-hub-task-detail-empty">Context usage: unknown (--)</div>`;
  const used = num(ctx.usedTokens);
  const limit = num(ctx.limitTokens);
  const input = num(ctx.inputTokens) ?? num(task.tokens?.input);
  const output = num(ctx.outputTokens) ?? num(task.tokens?.output);
  const cached = num(ctx.cachedTokens) ?? num(task.tokens?.cached);
  if (used !== undefined) parts.push(`Used ${formatTokens(used)} tok`);
  if (limit !== undefined) parts.push(`Limit ${formatTokens(limit)} tok`);
  if (used !== undefined && limit !== undefined && limit > 0) {
    parts.push(`${Math.round(Math.min(100, (used / limit) * 100))}%`);
  } else if (num(ctx?.pct) !== undefined) {
    parts.push(`${Math.round(Math.min(100, num(ctx?.pct)!))}%`);
  }
  if (input !== undefined) parts.push(`input ${formatTokens(input)}`);
  if (output !== undefined) parts.push(`output ${formatTokens(output)}`);
  if (cached !== undefined) parts.push(`cached ${formatTokens(cached)}`);
  if (parts.length === 0) return `<div class="agy-hub-task-detail-empty">Context usage: unknown (--)</div>`;
  return `<div class="agy-hub-task-detail-text">${esc(parts.join(' \u00b7 '))}</div>`;
}

export function renderTaskDetail(state: TaskDetailUiState, snapshot: TaskSnapshot | undefined): string {
  const detail = state.detail;
  const taskId = state.taskId;
  const task = detail?.task ?? snapshot;
  const closeBtn =
    `<button type="button" class="agy-hub-icon-btn agy-hub-wb-modal-close" data-agy-hub-control="task-close" ` +
    `title="Close (Esc)" aria-label="Close">\u00d7</button>`;
  if (!task) {
    const message = state.loading
      ? 'Loading task details…'
      : state.error || 'Task not found or already cleaned up.';
    return (
      `<div class="agy-hub-task-detail-layer">` +
      `<div class="agy-hub-task-detail-backdrop" data-agy-hub-control="task-close" data-agy-hub-task-detail-close="${esc(taskId)}"></div>` +
      `<div class="agy-hub-task-detail" role="dialog" aria-modal="true" aria-label="Task details" data-agy-hub-task-detail="${esc(taskId)}">` +
      `<div class="agy-hub-task-detail-head"><div class="agy-hub-task-detail-title">Task details</div>${closeBtn}</div>` +
      `<div class="agy-hub-task-detail-empty">${esc(message)}</div>` +
      `<div class="agy-hub-task-detail-actions">` +
      `<button type="button" class="agy-hub-btn agy-hub-btn--xs" data-agy-hub-control="task-refresh" data-agy-hub-value="${esc(taskId)}">Refresh</button>` +
      `</div>` +
      `</div>` +
      `</div>`
    );
  }
  const title = taskTitle(task);
  const active = task.status === 'running' || task.status === 'queued';
  const providerLabel = providerDisplayLabel(task.provider);
  const model = task.model || 'Unknown model';
  const started = formatTaskTime(task.startedAt) || 'Unknown';
  const ended = formatTaskTime(task.endedAt || (active ? '' : task.updatedAt || task.startedAt));
  const prompt = typeof task.prompt === 'string' && task.prompt.trim() ? task.prompt : '';
  const thinking = typeof task.thinking === 'string' && task.thinking.trim() ? task.thinking : '';
  const thinkingReason =
    detail?.thinkingUnavailableReason || task.thinkingUnavailableReason || TASK_THINKING_UNAVAILABLE;
  const logs = boundedLines(task.logs);
  const canMessage = detail?.canMessage === true;
  const unsupportedReason =
    detail?.messageUnsupportedReason ||
    (active
      ? 'Task is running and this provider does not support live intervention. Stop the task first.'
      : 'This task does not support follow-up messages.');
  const sendDisabled = !canMessage || state.sendBusy === true;
  const draft = state.draft ?? '';
  return (
    `<div class="agy-hub-task-detail-layer">` +
    `<div class="agy-hub-task-detail-backdrop" data-agy-hub-control="task-close" data-agy-hub-task-detail-close="${esc(taskId)}"></div>` +
    `<div class="agy-hub-task-detail" role="dialog" aria-modal="true" aria-label="Task details" data-agy-hub-task-detail="${esc(taskId)}" data-agy-hub-status="${esc(task.status)}">` +
    `<div class="agy-hub-task-detail-head">` +
    `<div class="agy-hub-task-detail-title">${esc(title)}</div>` +
    closeBtn +
    `</div>` +
    `<div class="agy-hub-task-detail-meta">` +
    `<span>${esc(providerIcon(task.provider || ''))} ${esc(providerLabel)}</span>` +
    ` \u00b7 <span>${esc(model)}</span>` +
    ` \u00b7 <span>${esc(taskStatusLabel(task.status))}</span>` +
    `</div>` +
    `<div class="agy-hub-task-detail-meta">` +
    `<span>ID: ${esc(task.taskId)}</span>` +
    ` \u00b7 <span>Started ${esc(started)}</span>` +
    (active
      ? ''
      : ` \u00b7 <span>Ended ${esc(ended || 'Unknown')}</span>`) +
    `</div>` +
    `<div class="agy-hub-task-detail-body">` +
    `<details class="agy-hub-task-detail-section" open>` +
    `<summary>Task content</summary>` +
    (prompt
      ? `<pre class="agy-hub-task-detail-pre">${esc(prompt)}</pre>`
      : `<div class="agy-hub-task-detail-empty">No task content recorded</div>`) +
    `</details>` +
    `<div class="agy-hub-task-detail-section">` +
    `<div class="agy-hub-task-detail-label">Context usage</div>` +
    renderContextUsage(task) +
    `</div>` +
    `<details class="agy-hub-task-detail-section"${thinking ? ' open' : ''}>` +
    `<summary>Thinking process</summary>` +
    (thinking
      ? `<pre class="agy-hub-task-detail-pre">${esc(thinking)}</pre>`
      : `<div class="agy-hub-task-detail-empty">${esc(thinkingReason)}</div>`) +
    `</details>` +
    `<div class="agy-hub-task-detail-section">` +
    `<div class="agy-hub-task-detail-label">Messages</div>` +
    renderMessages(task.messages) +
    `</div>` +
    `<div class="agy-hub-task-detail-section">` +
    `<div class="agy-hub-task-detail-label">Logs</div>` +
    (logs
      ? `<pre class="agy-hub-task-detail-pre agy-hub-task-detail-logs">${esc(logs)}</pre>`
      : `<div class="agy-hub-task-detail-empty">No logs yet</div>`) +
    `</div>` +
    (task.error ? `<div class="agy-hub-task-detail-error">\u26A0 ${esc(task.error)}</div>` : '') +
    (state.error ? `<div class="agy-hub-task-detail-error" role="alert">${esc(state.error)}</div>` : '') +
    (state.sendError ? `<div class="agy-hub-task-detail-error" role="alert">${esc(state.sendError)}</div>` : '') +
    (state.sendNotice ? `<div class="agy-hub-task-detail-notice">${esc(state.sendNotice)}</div>` : '') +
    `</div>` +
    `<div class="agy-hub-task-detail-foot">` +
    (active
      ? `<button type="button" class="agy-hub-btn agy-hub-btn--danger agy-hub-btn--xs" data-agy-hub-control="abort" data-agy-hub-value="${esc(
          task.taskId,
        )}">Force stop</button>`
      : '') +
    `<button type="button" class="agy-hub-btn agy-hub-btn--xs" data-agy-hub-control="task-refresh" data-agy-hub-value="${esc(
      task.taskId,
    )}">Refresh</button>` +
    `</div>` +
    `<div class="agy-hub-task-send">` +
    `<textarea class="agy-hub-task-send-input" data-agy-hub-input="task-message" rows="2" placeholder="${esc(
      canMessage ? 'Send a follow-up message to this task…' : 'Messages unavailable',
    )}"${sendDisabled ? ' disabled' : ''}>${esc(draft)}</textarea>` +
    `<div class="agy-hub-task-send-row">` +
    `<button type="button" class="agy-hub-btn agy-hub-btn--xs" data-agy-hub-control="task-send" data-agy-hub-value="${esc(
      task.taskId,
    )}"${sendDisabled ? ' disabled' : ''}>${state.sendBusy ? 'Sending…' : 'Send'}</button>` +
    (!canMessage
      ? `<span class="agy-hub-task-send-reason">${esc(unsupportedReason)}</span>`
      : '') +
    `</div>` +
    `</div>` +
    `</div>` +
    `</div>`
  );
}

/** Bottom task drawer: active subagents + running/queued tasks first, then the most recent finished. */
export function renderTaskDrawer(
  snapshot: HubPublicSnapshot | null,
  now: number,
  providerId?: string,
  detailState?: TaskDetailUiState | null,
): string {
  const filter = providerId && providerId !== 'overview' ? providerId : undefined;
  const allTasks = snapshot?.state.tasks ?? [];
  const activities = (snapshot?.activeSubagents ?? []).filter((a) => providerMatchesFilter(a.providerId, filter));
  const activityIds = new Set(activities.map((a) => a.id));
  const running = activeTasks(snapshot, filter).filter((t) => !activityIds.has(t.taskId));
  const recent = recentTasks(snapshot, filter).filter((t) => !activityIds.has(t.taskId));
  const activeCount = activities.filter((a) => a.status === 'running' || a.status === 'waiting').length;
  const body =
    activities.length || running.length || recent.length
      ? [
          ...activities.map((activity) =>
            activityHtml(activity, now, allTasks.some((t) => t && t.taskId === activity.id)),
          ),
          ...running.map((task) => taskHtml(task, now)),
          ...recent.map((task) => taskHtml(task, now)),
        ].join('')
      : `<div class="agy-hub-empty">No subagent tasks yet.</div>`;
  let detailHtml = '';
  if (detailState && detailState.taskId) {
    const liveTask =
      snapshot?.state.tasks.find((t) => t && t.taskId === detailState.taskId) ?? undefined;
    detailHtml = renderTaskDetail(detailState, liveTask);
  }
  return (
    `<div class="agy-hub-drawer">` +
    `<div class="agy-ds-section">Tasks (${activeCount + running.length} active)</div>` +
    body +
    `</div>` +
    detailHtml
  );
}
