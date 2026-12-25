"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.TASK_THINKING_UNAVAILABLE = exports.RECENT_TASK_LIMIT = void 0;
exports.taskTitle = taskTitle;
exports.taskStatusLabel = taskStatusLabel;
exports.formatTaskTime = formatTaskTime;
exports.formatCompactedSavedTokens = formatCompactedSavedTokens;
exports.renderCompactionBadge = renderCompactionBadge;
exports.providerCompactionSummary = providerCompactionSummary;
exports.activeTasks = activeTasks;
exports.recentTasks = recentTasks;
exports.renderTaskDetail = renderTaskDetail;
exports.renderTaskDrawer = renderTaskDrawer;
const types_1 = require("./types");
/** Contract v1 §F — legacy `workbuddy` aliases to `workbuddy-cn`; INTL stays isolated. */
function providerIdsAliasMatch(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || !a || !b)
        return false;
    if (a === b)
        return true;
    const sourceA = (0, types_1.normalizeHudWorkbuddySourceId)(a);
    const sourceB = (0, types_1.normalizeHudWorkbuddySourceId)(b);
    return sourceA !== null && sourceB !== null && sourceA === sourceB;
}
function providerMatchesFilter(value, filter) {
    if (!filter)
        return true;
    if (value === filter)
        return true;
    return providerIdsAliasMatch(value, filter);
}
exports.RECENT_TASK_LIMIT = 5;
exports.TASK_THINKING_UNAVAILABLE = 'Thinking process not returned by this provider';
function taskTitle(task) {
    if (!task)
        return 'Untitled task';
    const explicit = typeof task.title === 'string' ? task.title.trim() : '';
    if (explicit && explicit !== task.taskId)
        return explicit;
    const prompt = typeof task.prompt === 'string' ? task.prompt : '';
    for (const rawLine of prompt.split(/\r?\n/)) {
        const line = rawLine
            .replace(/^\s*(?:#{1,6}|>|[-*+]|\d+[.)])\s+/, '')
            .replace(/[*_`~]/g, '')
            .replace(/\s+/g, ' ')
            .trim();
        if (line)
            return line.length > 60 ? `${line.slice(0, 59)}…` : line;
    }
    const model = (0, types_1.shortName)(task.model, 24);
    return model ? `${model} task` : 'Untitled task';
}
function taskStatusLabel(status) {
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
function formatTaskTime(iso) {
    if (!iso)
        return '';
    const date = new Date(iso);
    const ms = date.getTime();
    if (!Number.isFinite(ms))
        return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
function boundedLines(lines, limit = 20) {
    if (!Array.isArray(lines))
        return '';
    return lines
        .slice(-limit)
        .map((line) => String(line ?? ''))
        .join('\n');
}
/** Contract UI v3.6 §2 — format saved tokens for the subtle compaction history pill. */
function formatCompactedSavedTokens(savedTokensEst) {
    const n = typeof savedTokensEst === 'number' && Number.isFinite(savedTokensEst) && savedTokensEst > 0
        ? savedTokensEst
        : 0;
    const k = n / 1000;
    const text = k >= 10 ? String(Math.round(k)) : k.toFixed(1).replace(/\.0$/, '');
    return `~${text}k`;
}
/** Contract UI v3.6 §2 — subtle gray pill `Compressed ×N · saves ~Xk` for compacted runs. */
function renderCompactionBadge(run) {
    if (!run)
        return '';
    const raw = Number(run.compactionCount ?? 0);
    if (!Number.isFinite(raw) || raw <= 0)
        return '';
    const count = Math.floor(raw);
    const saved = formatCompactedSavedTokens(run.savedTokensEst);
    return (`<span class="agy-hub-compaction-badge" data-agy-compaction-count="${(0, types_1.esc)(String(count))}" ` +
        `title="Context compacted \u00d7${count} \u00b7 saved ${(0, types_1.esc)(saved)} tokens">` +
        `Compressed \u00d7${(0, types_1.esc)(String(count))} \u00b7 saves ${(0, types_1.esc)(saved)}</span>`);
}
/** Aggregate compaction metrics for a provider's task history rows. */
function providerCompactionSummary(snapshot, providerId) {
    const tasks = snapshot?.state?.tasks ?? [];
    let count = 0;
    let saved = 0;
    for (const task of tasks) {
        if (!task || (task.provider !== providerId && !providerIdsAliasMatch(task.provider, providerId)))
            continue;
        const c = Number(task.compactionCount ?? 0);
        if (!Number.isFinite(c) || c <= 0)
            continue;
        count += Math.floor(c);
        const s = Number(task.savedTokensEst ?? 0);
        if (Number.isFinite(s) && s > 0)
            saved += Math.floor(s);
    }
    return count > 0 ? { compactionCount: count, savedTokensEst: saved } : null;
}
function activeTasks(snapshot, providerId) {
    const filter = providerId && providerId !== 'overview' ? providerId : undefined;
    return (snapshot?.state.tasks ?? []).filter((t) => (t.status === 'running' || t.status === 'queued') && providerMatchesFilter(t.provider, filter));
}
function recentTasks(snapshot, providerId) {
    const filter = providerId && providerId !== 'overview' ? providerId : undefined;
    const tasks = snapshot?.state.tasks ?? [];
    return tasks
        .filter((t) => t.status !== 'running' && t.status !== 'queued' && providerMatchesFilter(t.provider, filter))
        .slice(-exports.RECENT_TASK_LIMIT)
        .reverse();
}
function statusIcon(status) {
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
function activityStatusIcon(status) {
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
function taskTimeText(task, now) {
    if (task.status === 'running' || task.status === 'queued') {
        const started = Date.parse(task.startedAt || '');
        if (!Number.isFinite(started))
            return task.startedAt ? `Started ${formatTaskTime(task.startedAt)}` : '';
        const age = Math.max(0, Math.round((now - started) / 1000));
        return age ? `${age}s` : '';
    }
    const ended = formatTaskTime(task.endedAt || task.updatedAt || task.startedAt);
    return ended ? `Ended ${ended}` : 'End time unknown';
}
function contextCompactText(task) {
    const ctx = task.contextUsage;
    if (!ctx)
        return '';
    const parts = [];
    if (typeof ctx.usedTokens === 'number' && Number.isFinite(ctx.usedTokens)) {
        parts.push(`ctx ${(0, types_1.formatTokens)(ctx.usedTokens)}${typeof ctx.limitTokens === 'number' && Number.isFinite(ctx.limitTokens) ? `/${(0, types_1.formatTokens)(ctx.limitTokens)}` : ''}`);
    }
    const pct = typeof ctx.pct === 'number' && Number.isFinite(ctx.pct)
        ? ctx.pct
        : typeof ctx.usedTokens === 'number' && typeof ctx.limitTokens === 'number' && ctx.limitTokens > 0
            ? (ctx.usedTokens / ctx.limitTokens) * 100
            : undefined;
    if (pct !== undefined)
        parts.push(`${Math.round(Math.min(100, Math.max(0, pct)))}%`);
    return parts.join(' ');
}
function taskHtml(task, now) {
    const tokens = task.tokens
        ? `in ${(0, types_1.formatTokens)(task.tokens.input)} \u00b7 out ${(0, types_1.formatTokens)(task.tokens.output)}`
        : '';
    const spent = task.spent ?? (task.spentCredits !== undefined ? `${task.spentCredits} cr` : '');
    const logs = boundedLines(task.logs);
    const abortable = task.status === 'running' || task.status === 'queued';
    const recoverable = task.status === 'failed' || task.status === 'aborted' || task.status === 'interrupted';
    const title = taskTitle(task);
    const providerLabel = (0, types_1.providerDisplayLabel)(task.provider);
    const providerGlyph = (0, types_1.providerIcon)(task.provider || '');
    const model = task.model ? (0, types_1.shortName)(task.model, 24) : 'Unknown model';
    const time = taskTimeText(task, now);
    const ctx = contextCompactText(task);
    const meta = [task.tier, spent, tokens, ctx, time].filter(Boolean).join(' \u00b7 ');
    const compactionBadge = renderCompactionBadge(task);
    return (`<div class="agy-hub-task agy-hub-task--clickable" role="button" tabindex="0" ` +
        `data-agy-hub-task="${(0, types_1.esc)(task.taskId)}" data-agy-hub-status="${(0, types_1.esc)(task.status)}" ` +
        `data-agy-hub-control="task-open" data-agy-hub-value="${(0, types_1.esc)(task.taskId)}" ` +
        `title="Click to view task details \u00b7 ID: ${(0, types_1.esc)(task.taskId)}">` +
        `<div class="agy-hub-task-head">` +
        `<span>${statusIcon(task.status)}</span>` +
        `<span class="agy-hub-task-title">${(0, types_1.esc)(title)}</span>` +
        `<span class="agy-hub-task-status">${(0, types_1.esc)(taskStatusLabel(task.status))}</span>` +
        (abortable
            ? `<button type="button" class="agy-hub-abort" data-agy-hub-control="abort" data-agy-hub-value="${(0, types_1.esc)(task.taskId)}">Abort</button>`
            : '') +
        (recoverable
            ? `<button type="button" class="agy-hub-recover" data-agy-hub-control="recover-activity" data-agy-hub-value="${(0, types_1.esc)(task.taskId)}">Recover</button>`
            : '') +
        `</div>` +
        `<div class="agy-hub-provider-meta agy-hub-task-provider">` +
        `<span class="agy-hub-task-provider-label">${(0, types_1.esc)(providerGlyph)} ${(0, types_1.esc)(providerLabel)}</span>` +
        ` \u00b7 <span class="agy-hub-task-model">${(0, types_1.esc)(model)}</span>` +
        `</div>` +
        (meta || compactionBadge
            ? `<div class="agy-hub-provider-meta">${(0, types_1.esc)(meta)}${compactionBadge ? ` ${compactionBadge}` : ''}</div>`
            : '') +
        (task.error ? `<div class="agy-hub-provider-meta">\u26A0 ${(0, types_1.esc)(task.error)}</div>` : '') +
        (logs ? `<div class="agy-hub-task-logs">${(0, types_1.esc)(logs)}</div>` : '') +
        `</div>`);
}
function activityHtml(activity, now, hasTask = false) {
    const active = activity.status === 'running' || activity.status === 'waiting';
    const recoverable = !!activity.anomaly || activity.status === 'failed' || activity.status === 'aborted';
    const speed = activity.tokensPerSec !== undefined && Number.isFinite(activity.tokensPerSec)
        ? `${activity.tokensPerSec.toFixed(1)} tok/s`
        : '';
    const context = activity.contextUsagePct !== undefined && Number.isFinite(activity.contextUsagePct)
        ? `ctx ${Math.round(activity.contextUsagePct)}%`
        : '';
    const tokens = `in ${(0, types_1.formatTokens)(activity.inputTokens)} \u00b7 out ${(0, types_1.formatTokens)(activity.outputTokens)}`;
    const age = Math.max(0, Math.round((now - activity.startedAt) / 1000));
    const providerLabel = (0, types_1.providerDisplayLabel)(activity.providerId);
    const meta = [
        activity.source,
        `${(0, types_1.providerIcon)(activity.providerId || '')} ${providerLabel}`,
        (0, types_1.shortName)(activity.modelId, 24),
        speed,
        context,
        tokens,
        age ? `${age}s` : '',
    ]
        .filter(Boolean)
        .join(' \u00b7 ');
    const anomaly = activity.anomaly
        ? `<div class="agy-hub-provider-meta">\u26A0 ${(0, types_1.esc)(activity.anomaly.kind)}: ${(0, types_1.esc)(activity.anomaly.message)}</div>`
        : '';
    return (`<div class="agy-hub-task${hasTask ? ' agy-hub-task--clickable' : ''}" data-agy-hub-activity="${(0, types_1.esc)(activity.id)}" data-agy-hub-status="${(0, types_1.esc)(activity.status)}"` +
        (hasTask
            ? ` role="button" tabindex="0" data-agy-hub-control="task-open" data-agy-hub-value="${(0, types_1.esc)(activity.id)}"`
            : '') +
        `>` +
        `<div class="agy-hub-task-head">` +
        `<span>${activityStatusIcon(activity.status)}</span>` +
        `<span class="agy-hub-task-title">${(0, types_1.esc)(providerLabel)} \u00b7 ${(0, types_1.esc)((0, types_1.shortName)(activity.modelId, 22) || 'Unknown model')}</span>` +
        `<span class="agy-hub-task-status">${(0, types_1.esc)(activity.status)}</span>` +
        (active
            ? `<button type="button" class="agy-hub-abort" data-agy-hub-control="abort-activity" data-agy-hub-value="${(0, types_1.esc)(activity.id)}">Abort</button>`
            : '') +
        (recoverable
            ? `<button type="button" class="agy-hub-recover" data-agy-hub-control="recover-activity" data-agy-hub-value="${(0, types_1.esc)(activity.id)}">Recover</button>`
            : '') +
        `</div>` +
        `<div class="agy-hub-provider-meta">${(0, types_1.esc)(meta)}</div>` +
        anomaly +
        `</div>`);
}
function renderMessages(messages) {
    if (!Array.isArray(messages) || messages.length === 0) {
        return `<div class="agy-hub-task-detail-empty">No messages yet</div>`;
    }
    return (`<div class="agy-hub-task-messages">` +
        messages
            .map((msg) => {
            const role = msg?.role === 'assistant' ? 'Assistant' : 'User';
            const at = formatTaskTime(msg?.at);
            const truncated = msg?.truncated ? ' (truncated)' : '';
            return (`<div class="agy-hub-task-message agy-hub-task-message--${msg?.role === 'assistant' ? 'assistant' : 'user'}">` +
                `<div class="agy-hub-task-message-head">${(0, types_1.esc)(role)}${at ? ` \u00b7 ${(0, types_1.esc)(at)}` : ''}${(0, types_1.esc)(truncated)}</div>` +
                `<div class="agy-hub-task-message-text">${(0, types_1.esc)(msg?.text ?? '')}</div>` +
                `</div>`);
        })
            .join('') +
        `</div>`);
}
function renderContextUsage(task) {
    const ctx = task.contextUsage;
    const parts = [];
    const num = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
    if (!ctx)
        return `<div class="agy-hub-task-detail-empty">Context usage: unknown (--)</div>`;
    const used = num(ctx.usedTokens);
    const limit = num(ctx.limitTokens);
    const input = num(ctx.inputTokens) ?? num(task.tokens?.input);
    const output = num(ctx.outputTokens) ?? num(task.tokens?.output);
    const cached = num(ctx.cachedTokens) ?? num(task.tokens?.cached);
    if (used !== undefined)
        parts.push(`Used ${(0, types_1.formatTokens)(used)} tok`);
    if (limit !== undefined)
        parts.push(`Limit ${(0, types_1.formatTokens)(limit)} tok`);
    if (used !== undefined && limit !== undefined && limit > 0) {
        parts.push(`${Math.round(Math.min(100, (used / limit) * 100))}%`);
    }
    else if (num(ctx?.pct) !== undefined) {
        parts.push(`${Math.round(Math.min(100, num(ctx?.pct)))}%`);
    }
    if (input !== undefined)
        parts.push(`input ${(0, types_1.formatTokens)(input)}`);
    if (output !== undefined)
        parts.push(`output ${(0, types_1.formatTokens)(output)}`);
    if (cached !== undefined)
        parts.push(`cached ${(0, types_1.formatTokens)(cached)}`);
    if (parts.length === 0)
        return `<div class="agy-hub-task-detail-empty">Context usage: unknown (--)</div>`;
    return `<div class="agy-hub-task-detail-text">${(0, types_1.esc)(parts.join(' \u00b7 '))}</div>`;
}
function renderTaskDetail(state, snapshot) {
    const detail = state.detail;
    const taskId = state.taskId;
    const task = detail?.task ?? snapshot;
    const closeBtn = `<button type="button" class="agy-hub-icon-btn agy-hub-wb-modal-close" data-agy-hub-control="task-close" ` +
        `title="Close (Esc)" aria-label="Close">\u00d7</button>`;
    if (!task) {
        const message = state.loading
            ? 'Loading task details…'
            : state.error || 'Task not found or already cleaned up.';
        return (`<div class="agy-hub-task-detail-layer">` +
            `<div class="agy-hub-task-detail-backdrop" data-agy-hub-control="task-close" data-agy-hub-task-detail-close="${(0, types_1.esc)(taskId)}"></div>` +
            `<div class="agy-hub-task-detail" role="dialog" aria-modal="true" aria-label="Task details" data-agy-hub-task-detail="${(0, types_1.esc)(taskId)}">` +
            `<div class="agy-hub-task-detail-head"><div class="agy-hub-task-detail-title">Task details</div>${closeBtn}</div>` +
            `<div class="agy-hub-task-detail-empty">${(0, types_1.esc)(message)}</div>` +
            `<div class="agy-hub-task-detail-actions">` +
            `<button type="button" class="agy-hub-btn agy-hub-btn--xs" data-agy-hub-control="task-refresh" data-agy-hub-value="${(0, types_1.esc)(taskId)}">Refresh</button>` +
            `</div>` +
            `</div>` +
            `</div>`);
    }
    const title = taskTitle(task);
    const active = task.status === 'running' || task.status === 'queued';
    const providerLabel = (0, types_1.providerDisplayLabel)(task.provider);
    const model = task.model || 'Unknown model';
    const started = formatTaskTime(task.startedAt) || 'Unknown';
    const ended = formatTaskTime(task.endedAt || (active ? '' : task.updatedAt || task.startedAt));
    const prompt = typeof task.prompt === 'string' && task.prompt.trim() ? task.prompt : '';
    const thinking = typeof task.thinking === 'string' && task.thinking.trim() ? task.thinking : '';
    const thinkingReason = detail?.thinkingUnavailableReason || task.thinkingUnavailableReason || exports.TASK_THINKING_UNAVAILABLE;
    const logs = boundedLines(task.logs);
    const canMessage = detail?.canMessage === true;
    const unsupportedReason = detail?.messageUnsupportedReason ||
        (active
            ? 'Task is running and this provider does not support live intervention. Stop the task first.'
            : 'This task does not support follow-up messages.');
    const sendDisabled = !canMessage || state.sendBusy === true;
    const draft = state.draft ?? '';
    return (`<div class="agy-hub-task-detail-layer">` +
        `<div class="agy-hub-task-detail-backdrop" data-agy-hub-control="task-close" data-agy-hub-task-detail-close="${(0, types_1.esc)(taskId)}"></div>` +
        `<div class="agy-hub-task-detail" role="dialog" aria-modal="true" aria-label="Task details" data-agy-hub-task-detail="${(0, types_1.esc)(taskId)}" data-agy-hub-status="${(0, types_1.esc)(task.status)}">` +
        `<div class="agy-hub-task-detail-head">` +
        `<div class="agy-hub-task-detail-title">${(0, types_1.esc)(title)}</div>` +
        closeBtn +
        `</div>` +
        `<div class="agy-hub-task-detail-meta">` +
        `<span>${(0, types_1.esc)((0, types_1.providerIcon)(task.provider || ''))} ${(0, types_1.esc)(providerLabel)}</span>` +
        ` \u00b7 <span>${(0, types_1.esc)(model)}</span>` +
        ` \u00b7 <span>${(0, types_1.esc)(taskStatusLabel(task.status))}</span>` +
        `</div>` +
        `<div class="agy-hub-task-detail-meta">` +
        `<span>ID: ${(0, types_1.esc)(task.taskId)}</span>` +
        ` \u00b7 <span>Started ${(0, types_1.esc)(started)}</span>` +
        (active
            ? ''
            : ` \u00b7 <span>Ended ${(0, types_1.esc)(ended || 'Unknown')}</span>`) +
        `</div>` +
        `<div class="agy-hub-task-detail-body">` +
        `<details class="agy-hub-task-detail-section" open>` +
        `<summary>Task content</summary>` +
        (prompt
            ? `<pre class="agy-hub-task-detail-pre">${(0, types_1.esc)(prompt)}</pre>`
            : `<div class="agy-hub-task-detail-empty">No task content recorded</div>`) +
        `</details>` +
        `<div class="agy-hub-task-detail-section">` +
        `<div class="agy-hub-task-detail-label">Context usage</div>` +
        renderContextUsage(task) +
        `</div>` +
        `<details class="agy-hub-task-detail-section"${thinking ? ' open' : ''}>` +
        `<summary>Thinking process</summary>` +
        (thinking
            ? `<pre class="agy-hub-task-detail-pre">${(0, types_1.esc)(thinking)}</pre>`
            : `<div class="agy-hub-task-detail-empty">${(0, types_1.esc)(thinkingReason)}</div>`) +
        `</details>` +
        `<div class="agy-hub-task-detail-section">` +
        `<div class="agy-hub-task-detail-label">Messages</div>` +
        renderMessages(task.messages) +
        `</div>` +
        `<div class="agy-hub-task-detail-section">` +
        `<div class="agy-hub-task-detail-label">Logs</div>` +
        (logs
            ? `<pre class="agy-hub-task-detail-pre agy-hub-task-detail-logs">${(0, types_1.esc)(logs)}</pre>`
            : `<div class="agy-hub-task-detail-empty">No logs yet</div>`) +
        `</div>` +
        (task.error ? `<div class="agy-hub-task-detail-error">\u26A0 ${(0, types_1.esc)(task.error)}</div>` : '') +
        (state.error ? `<div class="agy-hub-task-detail-error" role="alert">${(0, types_1.esc)(state.error)}</div>` : '') +
        (state.sendError ? `<div class="agy-hub-task-detail-error" role="alert">${(0, types_1.esc)(state.sendError)}</div>` : '') +
        (state.sendNotice ? `<div class="agy-hub-task-detail-notice">${(0, types_1.esc)(state.sendNotice)}</div>` : '') +
        `</div>` +
        `<div class="agy-hub-task-detail-foot">` +
        (active
            ? `<button type="button" class="agy-hub-btn agy-hub-btn--danger agy-hub-btn--xs" data-agy-hub-control="abort" data-agy-hub-value="${(0, types_1.esc)(task.taskId)}">Force stop</button>`
            : '') +
        `<button type="button" class="agy-hub-btn agy-hub-btn--xs" data-agy-hub-control="task-refresh" data-agy-hub-value="${(0, types_1.esc)(task.taskId)}">Refresh</button>` +
        `</div>` +
        `<div class="agy-hub-task-send">` +
        `<textarea class="agy-hub-task-send-input" data-agy-hub-input="task-message" rows="2" placeholder="${(0, types_1.esc)(canMessage ? 'Send a follow-up message to this task…' : 'Messages unavailable')}"${sendDisabled ? ' disabled' : ''}>${(0, types_1.esc)(draft)}</textarea>` +
        `<div class="agy-hub-task-send-row">` +
        `<button type="button" class="agy-hub-btn agy-hub-btn--xs" data-agy-hub-control="task-send" data-agy-hub-value="${(0, types_1.esc)(task.taskId)}"${sendDisabled ? ' disabled' : ''}>${state.sendBusy ? 'Sending…' : 'Send'}</button>` +
        (!canMessage
            ? `<span class="agy-hub-task-send-reason">${(0, types_1.esc)(unsupportedReason)}</span>`
            : '') +
        `</div>` +
        `</div>` +
        `</div>` +
        `</div>`);
}
/** Bottom task drawer: active subagents + running/queued tasks first, then the most recent finished. */
function renderTaskDrawer(snapshot, now, providerId, detailState) {
    const filter = providerId && providerId !== 'overview' ? providerId : undefined;
    const allTasks = snapshot?.state.tasks ?? [];
    const activities = (snapshot?.activeSubagents ?? []).filter((a) => providerMatchesFilter(a.providerId, filter));
    const activityIds = new Set(activities.map((a) => a.id));
    const running = activeTasks(snapshot, filter).filter((t) => !activityIds.has(t.taskId));
    const recent = recentTasks(snapshot, filter).filter((t) => !activityIds.has(t.taskId));
    const activeCount = activities.filter((a) => a.status === 'running' || a.status === 'waiting').length;
    const body = activities.length || running.length || recent.length
        ? [
            ...activities.map((activity) => activityHtml(activity, now, allTasks.some((t) => t && t.taskId === activity.id))),
            ...running.map((task) => taskHtml(task, now)),
            ...recent.map((task) => taskHtml(task, now)),
        ].join('')
        : `<div class="agy-hub-empty">No subagent tasks yet.</div>`;
    let detailHtml = '';
    if (detailState && detailState.taskId) {
        const liveTask = snapshot?.state.tasks.find((t) => t && t.taskId === detailState.taskId) ?? undefined;
        detailHtml = renderTaskDetail(detailState, liveTask);
    }
    return (`<div class="agy-hub-drawer">` +
        `<div class="agy-ds-section">Tasks (${activeCount + running.length} active)</div>` +
        body +
        `</div>` +
        detailHtml);
}
//# sourceMappingURL=taskDrawer.js.map