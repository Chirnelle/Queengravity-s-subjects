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
    let parentOpen = false;
    let logsOpen = false;
    let filesOpen = true;
    let snapshot = null;
    let detail = null;
    let sending = false;
    let sendError = '';
    let closing = false;
    let pollTimer = null;
    let lastBodySig = '';
    let lastSwitchSig = '';
    // Persistent DOM shell refs — created once per open(), never wiped by polling.
    let paneEl = null;
    let glyphWrapEl = null;
    let titleEl = null;
    let fullViewBtn = null;
    let switchEl = null;
    let closeBtn = null;
    let bodyEl = null;
    let errEl = null;
    let inputEl = null;
    let chipEl = null;
    let stopBtn = null;
    let sendBtn = null;
    const currentTask = () => detail?.task ?? snapshot?.state?.tasks?.find((t) => t.taskId === openTaskId) ?? null;
    const isActive = (t) => !!t && (t.status === 'running' || t.status === 'queued');
    const clearPoll = () => {
        if (pollTimer !== null) {
            win.clearTimeout(pollTimer);
            pollTimer = null;
        }
    };
    const handleKeyDown = (ev) => {
        if (ev.key === 'Escape' && openTaskId && !closing) {
            ev.preventDefault();
            ev.stopPropagation();
            close();
        }
    };
    const handleCloseAction = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        close();
    };
    const handleFullView = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        fullView = !fullView;
        paneEl?.classList.toggle('is-full', fullView);
        if (fullViewBtn) {
            fullViewBtn.textContent = fullView ? 'Compact' : 'Full View';
            fullViewBtn.classList.toggle('is-active', fullView);
        }
    };
    const handleSwitch = () => {
        const next = switchEl?.value || '';
        if (next && next !== openTaskId)
            open(next);
    };
    const handleAbort = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const taskId = openTaskId;
        if (!taskId)
            return;
        void (async () => {
            await deps.onAbortTask(taskId);
            deps.onStateChange?.();
            if (openTaskId === taskId)
                void load(taskId);
        })();
    };
    const doSend = () => {
        const taskId = openTaskId;
        const msg = (inputEl?.value ?? '').trim();
        if (!taskId || !msg || sending)
            return;
        sending = true;
        sendError = '';
        syncFooter();
        void (async () => {
            let res = null;
            try {
                res = await deps.onSendMessage(taskId, msg);
            }
            catch {
                res = { ok: false, error: 'Failed to send message' };
            }
            sending = false;
            if (res && res.ok === false) {
                sendError = res.error || 'Failed to send message';
            }
            else if (inputEl) {
                inputEl.value = '';
            }
            syncFooter();
            deps.onStateChange?.();
            if (openTaskId === taskId)
                void load(taskId);
        })();
    };
    const handleBodyClick = (ev) => {
        const btn = ev.target?.closest?.('[data-agy-action]');
        const action = btn?.getAttribute('data-agy-action');
        if (action === 'toggle-review') {
            ev.preventDefault();
            ev.stopPropagation();
            showReview = !showReview;
            lastBodySig = '';
            syncBody();
        }
        else if (action === 'toggle-files') {
            ev.preventDefault();
            ev.stopPropagation();
            filesOpen = !filesOpen;
            lastBodySig = '';
            syncBody();
        }
    };
    const handleBodyToggle = (ev) => {
        const target = ev.target;
        if (!target || target.tagName !== 'DETAILS')
            return;
        const sec = target.getAttribute('data-sa-sec');
        if (sec === 'parent')
            parentOpen = target.open;
        else if (sec === 'logs')
            logsOpen = target.open;
    };
    const ensureShell = () => {
        if (paneEl)
            return paneEl;
        paneEl = doc.createElement('aside');
        paneEl.className = fullView ? 'agy-sa-pane is-full' : 'agy-sa-pane';
        paneEl.setAttribute('data-agy-subagent-pane', '1');
        // Persistent top header (never destroyed by polling)
        const head = doc.createElement('div');
        head.className = 'agy-sa-pane-head';
        glyphWrapEl = doc.createElement('span');
        glyphWrapEl.className = 'agy-sa-pane-glyph';
        titleEl = doc.createElement('span');
        titleEl.className = 'agy-sa-pane-title';
        titleEl.textContent = 'Subagent';
        fullViewBtn = doc.createElement('button');
        fullViewBtn.type = 'button';
        fullViewBtn.className = fullView ? 'agy-sa-pane-text-btn is-active' : 'agy-sa-pane-text-btn';
        fullViewBtn.setAttribute('data-agy-action', 'full-view');
        fullViewBtn.textContent = fullView ? 'Compact' : 'Full View';
        fullViewBtn.addEventListener('click', handleFullView);
        switchEl = doc.createElement('select');
        switchEl.className = 'agy-sa-pane-switch';
        switchEl.setAttribute('data-agy-role', 'task-switch');
        switchEl.setAttribute('aria-label', 'Switch subagent task');
        switchEl.title = 'Switch subagent task';
        switchEl.addEventListener('change', handleSwitch);
        closeBtn = doc.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'agy-sa-pane-close';
        closeBtn.setAttribute('data-agy-action', 'close');
        closeBtn.setAttribute('aria-label', 'Close');
        closeBtn.title = 'Close pane (Esc)';
        closeBtn.textContent = '×';
        closeBtn.addEventListener('mousedown', handleCloseAction);
        closeBtn.addEventListener('click', handleCloseAction);
        head.appendChild(glyphWrapEl);
        head.appendChild(titleEl);
        head.appendChild(fullViewBtn);
        head.appendChild(switchEl);
        head.appendChild(closeBtn);
        // Scrollable body
        bodyEl = doc.createElement('div');
        bodyEl.className = 'agy-sa-pane-body';
        bodyEl.addEventListener('click', handleBodyClick);
        bodyEl.addEventListener('toggle', handleBodyToggle, true);
        // Persistent rounded native-style composer footer
        const foot = doc.createElement('div');
        foot.className = 'agy-sa-pane-foot';
        errEl = doc.createElement('div');
        errEl.className = 'agy-sa-err';
        errEl.style.display = 'none';
        const composer = doc.createElement('div');
        composer.className = 'agy-sa-pane-composer';
        inputEl = doc.createElement('textarea');
        inputEl.className = 'agy-sa-pane-input';
        inputEl.rows = 2;
        inputEl.placeholder = 'Message subagent, @ to mention...';
        inputEl.addEventListener('keydown', (ev) => {
            if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
                ev.preventDefault();
                doSend();
            }
        });
        const footRow = doc.createElement('div');
        footRow.className = 'agy-sa-pane-foot-row';
        chipEl = doc.createElement('span');
        chipEl.className = 'agy-sa-pane-chip';
        const actions = doc.createElement('div');
        actions.className = 'agy-sa-pane-foot-actions';
        stopBtn = doc.createElement('button');
        stopBtn.type = 'button';
        stopBtn.className = 'agy-sa-pane-stop';
        stopBtn.setAttribute('data-agy-action', 'abort');
        stopBtn.textContent = 'Stop';
        stopBtn.style.display = 'none';
        stopBtn.addEventListener('click', handleAbort);
        sendBtn = doc.createElement('button');
        sendBtn.type = 'button';
        sendBtn.className = 'agy-sa-pane-send';
        sendBtn.setAttribute('data-agy-action', 'send');
        sendBtn.setAttribute('aria-label', 'Send');
        sendBtn.title = 'Send message';
        sendBtn.textContent = '→';
        sendBtn.addEventListener('click', (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            doSend();
        });
        actions.appendChild(stopBtn);
        actions.appendChild(sendBtn);
        footRow.appendChild(chipEl);
        footRow.appendChild(actions);
        composer.appendChild(inputEl);
        composer.appendChild(footRow);
        foot.appendChild(errEl);
        foot.appendChild(composer);
        paneEl.appendChild(head);
        paneEl.appendChild(bodyEl);
        paneEl.appendChild(foot);
        doc.body.appendChild(paneEl);
        doc.addEventListener('keydown', handleKeyDown, true);
        return paneEl;
    };
    const syncHeader = () => {
        const task = currentTask();
        if (!titleEl || !glyphWrapEl || !switchEl)
            return;
        if (!task) {
            titleEl.textContent = 'Loading subagent…';
            titleEl.title = '';
            glyphWrapEl.innerHTML = '';
            return;
        }
        const title = (0, taskDrawer_1.taskTitle)(task);
        titleEl.textContent = title;
        titleEl.title = title;
        glyphWrapEl.innerHTML = (0, nativeSubagentRows_1.renderStatusGlyph)(task.status);
        const pool = snapshot?.state?.tasks?.length ? snapshot.state.tasks : [task];
        const list = pool.some((t) => t.taskId === task.taskId) ? pool : [task, ...pool];
        const switchSig = `${task.taskId}|${list.map((t) => `${t.taskId}:${(0, taskDrawer_1.taskTitle)(t)}`).join('|')}`;
        if (switchSig !== lastSwitchSig) {
            lastSwitchSig = switchSig;
            const existing = new Map();
            for (const opt of Array.from(switchEl.options)) {
                existing.set(opt.value, opt);
            }
            const wantedIds = new Set(list.map((t) => t.taskId));
            for (const [val, opt] of existing) {
                if (!wantedIds.has(val))
                    opt.remove();
            }
            list.forEach((t, idx) => {
                const label = (0, taskDrawer_1.taskTitle)(t);
                let opt = existing.get(t.taskId);
                if (!opt) {
                    opt = doc.createElement('option');
                    opt.value = t.taskId;
                }
                if (opt.textContent !== label)
                    opt.textContent = label;
                if (switchEl.options[idx] !== opt) {
                    switchEl.insertBefore(opt, switchEl.options[idx] ?? null);
                }
            });
            switchEl.value = task.taskId;
        }
    };
    const syncFooter = () => {
        const task = currentTask();
        const running = isActive(task);
        const canMsg = detail?.canMessage !== false && !sending;
        if (errEl) {
            errEl.textContent = sendError;
            errEl.style.display = sendError ? 'block' : 'none';
        }
        if (inputEl) {
            inputEl.disabled = !canMsg;
        }
        if (sendBtn) {
            sendBtn.disabled = !canMsg;
            sendBtn.textContent = sending ? '…' : '→';
        }
        if (stopBtn) {
            stopBtn.style.display = running ? 'inline-flex' : 'none';
        }
        if (chipEl) {
            const row = task ? (0, nativeSubagentRows_1.toNativeSubagentRowItem)(task) : null;
            chipEl.textContent = row?.badgeText || '';
        }
    };
    const syncBody = () => {
        if (!bodyEl)
            return;
        const task = currentTask();
        if (!task) {
            const sig = 'loading';
            if (sig !== lastBodySig) {
                lastBodySig = sig;
                bodyEl.innerHTML = '<div class="agy-sa-empty">Loading subagent details…</div>';
            }
            return;
        }
        const row = (0, nativeSubagentRows_1.toNativeSubagentRowItem)(task);
        const pct = (0, nativeSubagentRows_1.computeTaskContextPct)(task);
        const worked = formatWorked(task.startedAt, task.endedAt);
        const prompt = task.prompt || detail?.task?.prompt || '';
        const thinking = task.thinking || detail?.task?.thinking || detail?.thinkingUnavailableReason || task.thinkingUnavailableReason || '';
        const logs = (task.logs ?? []).join('\n');
        const msgs = detail?.task?.messages ?? task.messages ?? [];
        const files = detail?.changedFiles ?? task.changedFiles ?? [];
        const sig = [
            task.taskId,
            task.status,
            worked,
            pct ?? '',
            row.badgeText,
            prompt.length,
            thinking.length,
            logs.length,
            msgs.map((m) => `${m.role}:${m.text.length}`).join(','),
            files.map((f) => `${f.path}:${f.insertions}:${f.deletions}`).join(','),
            showReview ? '1' : '0',
            filesOpen ? '1' : '0',
        ].join('|');
        if (sig === lastBodySig)
            return;
        lastBodySig = sig;
        const workedRow = `<div class="agy-sa-worked-row">` +
            `<span class="agy-sa-worked-label">${(0, types_1.esc)(worked || (isActive(task) ? 'Working…' : 'Completed'))}</span>` +
            `<span class="agy-sa-ctx" title="Context usage">${(0, nativeSubagentRows_1.renderContextRingSvg)(pct)}<span>${pct === null ? '—' : `${pct}%`}</span></span>` +
            `<span class="agy-sa-badge">${(0, types_1.esc)(row.badgeText)}</span>` +
            `</div>`;
        const parentFold = prompt
            ? `<details class="agy-sa-sec" data-sa-sec="parent"${parentOpen ? ' open' : ''}>` +
                `<summary>Message from Parent Agent <span class="agy-sa-chev">›</span></summary>` +
                `<div class="agy-sa-sec-body">${formatInlineCode(prompt)}</div></details>`
            : '';
        const logCount = task.logs?.length ?? 0;
        const logBodyParts = [];
        if (thinking)
            logBodyParts.push(thinking);
        if (logs)
            logBodyParts.push(logs);
        const logsFold = `<details class="agy-sa-sec" data-sa-sec="logs"${logsOpen ? ' open' : ''}>` +
            `<summary>Explored files, thinking &amp; logs${logCount ? ` (${logCount})` : ''} <span class="agy-sa-chev">›</span></summary>` +
            `<div class="agy-sa-sec-body">${formatInlineCode(logBodyParts.join('\n\n') || 'No reasoning or logs captured yet.')}</div></details>`;
        const msgHtml = msgs.length
            ? msgs
                .map((m) => `<div class="agy-sa-msg${m.role === 'user' ? ' agy-sa-msg--user' : ''}">` +
                `<div class="agy-sa-msg-text">${formatInlineCode(m.text)}</div></div>`)
                .join('')
            : `<div class="agy-sa-empty">${isActive(task) ? 'Subagent is working…' : 'No output messages yet.'}</div>`;
        let filesCard = '';
        if (files.length > 0) {
            const ins = files.reduce((n, f) => n + (f.insertions || 0), 0);
            const del = files.reduce((n, f) => n + (f.deletions || 0), 0);
            const fileRows = filesOpen
                ? files
                    .map((f) => `<div class="agy-sa-file-row"><span class="agy-sa-file-path" title="${(0, types_1.esc)(f.path)}">${(0, types_1.esc)(f.path)}</span>` +
                    `<span class="agy-sa-file-stat"><span class="agy-sa-ins">+${f.insertions || 0}</span> <span class="agy-sa-del">-${f.deletions || 0}</span></span></div>` +
                    (showReview && f.diff ? renderDiffHtml(f.diff) : ''))
                    .join('')
                : '';
            filesCard =
                `<div class="agy-sa-files-card">` +
                    `<button type="button" class="agy-sa-files-head" data-agy-action="toggle-files">` +
                    `<span>${files.length} ${files.length === 1 ? 'file' : 'files'} changed</span>` +
                    `<span class="agy-sa-file-stat"><span class="agy-sa-ins">+${ins}</span> <span class="agy-sa-del">-${del}</span></span>` +
                    `<span class="agy-sa-chev">${filesOpen ? '⌄' : '›'}</span>` +
                    `</button>` +
                    `<div class="agy-sa-files-actions">` +
                    `<button type="button" class="agy-sa-review-btn${showReview ? ' is-active' : ''}" data-agy-action="toggle-review">${showReview ? 'Hide Review' : 'Review'}</button>` +
                    `</div>` +
                    (fileRows ? `<div class="agy-sa-files-list">${fileRows}</div>` : '') +
                    `</div>`;
        }
        const prevScrollTop = bodyEl.scrollTop;
        bodyEl.innerHTML = workedRow + parentFold + logsFold + `<div class="agy-sa-pane-msgs">${msgHtml}</div>` + filesCard;
        bodyEl.scrollTop = prevScrollTop;
    };
    function render() {
        if (!paneEl || !openTaskId)
            return;
        syncHeader();
        syncBody();
        syncFooter();
    }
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
                if (openTaskId === taskId)
                    void load(taskId);
            }, 1500);
        }
    };
    function open(taskId) {
        clearPoll();
        openTaskId = taskId;
        detail = null;
        sendError = '';
        showReview = false;
        lastBodySig = '';
        lastSwitchSig = '';
        ensureShell();
        render();
        void load(taskId);
    }
    function close() {
        if (closing)
            return;
        closing = true;
        try {
            clearPoll();
            doc.removeEventListener('keydown', handleKeyDown, true);
            if (paneEl) {
                paneEl.remove();
            }
            paneEl = null;
            glyphWrapEl = null;
            titleEl = null;
            fullViewBtn = null;
            switchEl = null;
            closeBtn = null;
            bodyEl = null;
            errEl = null;
            inputEl = null;
            chipEl = null;
            stopBtn = null;
            sendBtn = null;
            openTaskId = null;
            detail = null;
            sendError = '';
            lastBodySig = '';
            lastSwitchSig = '';
            deps.onStateChange?.();
        }
        finally {
            closing = false;
        }
    }
    const updateSnapshot = (next) => {
        snapshot = next;
        if (paneEl && openTaskId && !closing)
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