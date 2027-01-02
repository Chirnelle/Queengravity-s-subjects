"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.formatWorked = formatWorked;
exports.formatInlineCode = formatInlineCode;
exports.renderDiffHtml = renderDiffHtml;
exports.createSubagentDetailPane = createSubagentDetailPane;
const types_1 = require("./types");
const taskDrawer_1 = require("./taskDrawer");
const nativeSubagentRows_1 = require("./nativeSubagentRows");
function formatWorked(startedAt, endedAt) {
    const start = startedAt ? Date.parse(startedAt) : NaN;
    if (!Number.isFinite(start))
        return '';
    const parsedEnd = endedAt ? Date.parse(endedAt) : NaN;
    const end = Number.isFinite(parsedEnd) ? parsedEnd : Date.now();
    const total = Math.max(0, Math.floor((end - start) / 1000));
    const m = Math.floor(total / 60);
    const s = total % 60;
    return m > 0 ? `Worked for ${m}m ${s}s` : `Worked for ${s}s`;
}
function formatInlineCode(text) {
    const src = (text ?? '').replace(/\r\n/g, '\n');
    const parts = src.split('`');
    const html = parts.map((p, i) => (i % 2 === 1 ? `<code>${(0, types_1.esc)(p)}</code>` : (0, types_1.esc)(p))).join('');
    return html.replace(/\n/g, '<br>');
}
function renderDiffHtml(diff) {
    const rows = (diff ?? '').replace(/\r\n/g, '\n').split('\n').map((line) => {
        const cls = line.startsWith('@@')
            ? 'agy-sa-diff-hunk'
            : line.startsWith('+')
                ? 'agy-sa-diff-add'
                : line.startsWith('-')
                    ? 'agy-sa-diff-del'
                    : 'agy-sa-diff-ctx';
        return `<span class="agy-sa-diff-line ${cls}">${(0, types_1.esc)(line) || ' '}</span>`;
    });
    return `<div class="agy-sa-diff">${rows.join('')}</div>`;
}
function createSubagentDetailPane(deps) {
    const { doc, win } = deps;
    let openTaskId = null;
    let fullView = false;
    let showReview = false;
    let snapshot = null;
    let detail = null;
    let sending = false;
    let sendError = '';
    let pollTimer = null;
    let paneEl = null;
    const currentTask = () => detail?.task ?? snapshot?.state?.tasks?.find((t) => t.taskId === openTaskId) ?? null;
    const isActive = (t) => !!t && (t.status === 'running' || t.status === 'queued');
    const clearPoll = () => {
        if (pollTimer !== null) {
            win.clearTimeout(pollTimer);
            pollTimer = null;
        }
    };
    const load = async (taskId) => {
        let payload = null;
        try {
            payload = await deps.fetchTaskDetail(taskId);
        }
        catch {
            payload = null;
        }
        if (openTaskId !== taskId)
            return;
        detail = payload;
        render();
        clearPoll();
        if (isActive(currentTask())) {
            pollTimer = win.setTimeout(() => {
                pollTimer = null;
                if (openTaskId)
                    void load(openTaskId);
            }, 1500);
        }
    };
    const handleClick = (ev) => {
        const action = ev.target?.closest?.('[data-agy-action]')?.getAttribute('data-agy-action');
        const taskId = openTaskId;
        if (!action || !taskId)
            return;
        if (action === 'close')
            return void close();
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
                if (openTaskId === taskId)
                    void load(taskId);
            })();
            return;
        }
        if (action === 'send') {
            const ta = paneEl?.querySelector('.agy-sa-pane-input');
            const msg = (ta?.value ?? '').trim();
            if (!msg || sending)
                return;
            sending = true;
            sendError = '';
            render();
            void (async () => {
                let res = null;
                try {
                    res = await deps.onSendMessage(taskId, msg);
                }
                catch {
                    res = { ok: false, error: 'Failed to send message' };
                }
                sending = false;
                if (res && res.ok === false)
                    sendError = res.error || 'Failed to send message';
                else if (ta)
                    ta.value = '';
                deps.onStateChange?.();
                if (openTaskId === taskId)
                    void load(taskId);
            })();
        }
    };
    const handleChange = (ev) => {
        const el = ev.target;
        if (!el || el.getAttribute('data-agy-role') !== 'task-switch')
            return;
        const next = el.value;
        if (next && next !== openTaskId)
            open(next);
    };
    const ensurePane = () => {
        if (paneEl)
            return paneEl;
        paneEl = doc.createElement('aside');
        paneEl.className = 'agy-sa-pane';
        paneEl.setAttribute('data-agy-subagent-pane', '1');
        paneEl.addEventListener('click', handleClick);
        paneEl.addEventListener('change', handleChange);
        doc.body.appendChild(paneEl);
        return paneEl;
    };
    function render() {
        if (!paneEl)
            return;
        const prevInput = paneEl.querySelector('.agy-sa-pane-input')?.value ?? '';
        const task = currentTask();
        if (!task) {
            paneEl.innerHTML =
                `<div class="agy-sa-pane-head"><span class="agy-sa-pane-title">Loading subagent…</span>` +
                    `<button class="agy-sa-icon-btn" data-agy-action="close" type="button" aria-label="Close">×</button></div>`;
            return;
        }
        const row = (0, nativeSubagentRows_1.toNativeSubagentRowItem)(task);
        const pct = (0, nativeSubagentRows_1.computeTaskContextPct)(task);
        const running = isActive(task);
        const worked = formatWorked(task.startedAt, task.endedAt);
        const pool = snapshot?.state?.tasks?.length ? snapshot.state.tasks : [task];
        const list = pool.some((t) => t.taskId === task.taskId) ? pool : [task, ...pool];
        const options = list
            .map((t) => `<option value="${(0, types_1.esc)(t.taskId)}"${t.taskId === task.taskId ? ' selected' : ''}>${(0, types_1.esc)((0, taskDrawer_1.taskTitle)(t))}</option>`)
            .join('');
        const head = `<div class="agy-sa-pane-head">` +
            (0, nativeSubagentRows_1.renderStatusGlyph)(task.status) +
            `<span class="agy-sa-pane-title" title="${(0, types_1.esc)((0, taskDrawer_1.taskTitle)(task))}">${(0, types_1.esc)((0, taskDrawer_1.taskTitle)(task))}</span>` +
            `<button class="agy-sa-btn${fullView ? ' is-active' : ''}" data-agy-action="full-view" type="button">Full View</button>` +
            `<select class="agy-sa-task-switch" data-agy-role="task-switch" aria-label="Switch subagent task">${options}</select>` +
            `<button class="agy-sa-icon-btn" data-agy-action="close" type="button" aria-label="Close">×</button>` +
            `</div>`;
        const meta = `<div class="agy-sa-pane-meta"><span class="agy-sa-badge">${(0, types_1.esc)(row.badgeText)}</span>` +
            `<span class="agy-sa-ctx" title="Context usage">${(0, nativeSubagentRows_1.renderContextRingSvg)(pct)}<span>${pct === null ? '—' : `${pct}%`}</span></span>` +
            (worked ? `<span class="agy-sa-worked">${(0, types_1.esc)(worked)}</span>` : '') +
            `</div>`;
        const fold = (label, body, open = false) => `<details class="agy-sa-fold"${open ? ' open' : ''}><summary>${(0, types_1.esc)(label)}</summary><div class="agy-sa-fold-body">${formatInlineCode(body)}</div></details>`;
        const prompt = task.prompt || detail?.task?.prompt || '';
        const thinking = task.thinking || detail?.task?.thinking || detail?.thinkingUnavailableReason || task.thinkingUnavailableReason || '';
        const logs = (task.logs ?? []).join('\n');
        const folds = (prompt ? fold('Parent Message', prompt, true) : '') +
            fold('Thinking', thinking || 'No reasoning captured.') +
            fold(`Logs (${task.logs?.length ?? 0})`, logs || 'No logs yet.');
        const msgs = detail?.task?.messages ?? task.messages ?? [];
        const msgHtml = msgs.length
            ? msgs
                .map((m) => `<div class="agy-sa-msg is-${m.role}"><span class="agy-sa-msg-role">${(0, types_1.esc)(m.role)}</span>` +
                `<div class="agy-sa-msg-text">${formatInlineCode(m.text)}</div></div>`)
                .join('')
            : '<div class="agy-sa-msgs-empty">No messages yet.</div>';
        const files = detail?.changedFiles ?? task.changedFiles ?? [];
        const ins = files.reduce((n, f) => n + (f.insertions || 0), 0);
        const del = files.reduce((n, f) => n + (f.deletions || 0), 0);
        const fileRows = files
            .map((f) => `<div class="agy-sa-file-row"><span class="agy-sa-file-path">${(0, types_1.esc)(f.path)}</span>` +
            `<span class="agy-sa-file-stat"><span class="agy-sa-ins">+${f.insertions || 0}</span> <span class="agy-sa-del">-${f.deletions || 0}</span></span></div>` +
            (showReview && f.diff ? renderDiffHtml(f.diff) : ''))
            .join('');
        const filesCard = `<div class="agy-sa-files-card"><div class="agy-sa-files-head"><span>Changed Files (${files.length})</span>` +
            `<span class="agy-sa-file-stat"><span class="agy-sa-ins">+${ins}</span> <span class="agy-sa-del">-${del}</span></span>` +
            `<button class="agy-sa-btn${showReview ? ' is-active' : ''}" data-agy-action="toggle-review" type="button">Review Diff</button></div>` +
            (fileRows || '<div class="agy-sa-files-empty">No file changes.</div>') +
            `</div>`;
        const body = `<div class="agy-sa-pane-body">${folds}<div class="agy-sa-pane-msgs">${msgHtml}</div>${filesCard}</div>`;
        const canMsg = detail?.canMessage !== false && !sending;
        const foot = `<div class="agy-sa-pane-foot">` +
            (sendError ? `<div class="agy-sa-send-error">${(0, types_1.esc)(sendError)}</div>` : '') +
            `<textarea class="agy-sa-pane-input" placeholder="Message subagent..."${canMsg ? '' : ' disabled'}>${(0, types_1.esc)(prevInput)}</textarea>` +
            `<button class="agy-sa-btn agy-sa-send" data-agy-action="send" type="button"${canMsg ? '' : ' disabled'}>${sending ? 'Sending…' : 'Send'}</button>` +
            (running ? `<button class="agy-sa-btn agy-sa-btn-danger" data-agy-action="abort" type="button">Stop</button>` : '') +
            `</div>`;
        paneEl.innerHTML = head + meta + body + foot;
    }
    function open(taskId) {
        clearPoll();
        openTaskId = taskId;
        detail = null;
        sendError = '';
        ensurePane();
        paneEl?.classList.toggle('agy-sa-full', fullView);
        render();
        void load(taskId);
    }
    function close() {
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
    const updateSnapshot = (next) => {
        snapshot = next;
        if (paneEl && openTaskId)
            render();
    };
    return {
        open,
        close,
        updateSnapshot,
        getOpenTaskId: () => openTaskId,
        destroy() {
            close();
            snapshot = null;
        },
    };
}
//# sourceMappingURL=subagentDetailPane.js.map