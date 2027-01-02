"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.createInlineSubagentView = createInlineSubagentView;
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
const types_1 = require("./types");
const taskDrawer_1 = require("./taskDrawer");
const nativeSubagentRows_1 = require("./nativeSubagentRows");
const CONVERSATION_ROOT_SELECTOR = '[data-testid="conversation-view"], [data-testid="cascade-view"], [data-testid="autoscroll-viewport"], [role="log"], main';
const COMPOSER_ANCHOR_SELECTOR = '[data-testid="agent-input-box"], .no-focus-agent-input, [role="combobox"][contenteditable="true"][aria-label="Message input"]';
const IGNORED_ANCESTOR_SELECTOR = '.agy-hub-root, #agy-deepseek-hud, #agy-deepseek-popover, [data-agy-inline-subagent]';
const THINKING_TRIGGER_SELECTOR = '[data-testid="thinking-collapsible-trigger"]';
const SUBAGENT_TOOL_RE = /\b(?:mcp_subagent-hub_)?(offload_fast_task|delegate_heavy_subagent|submit_and_wait|swarm_control)\b/i;
const THINKING_ANCHOR_RE = /(?:\b(?:Worked for|Working|Thought for|Thinking|Explored|Executed|Ran)\b|已思考|思考中|正在思考|思考过程|已工作|工作中|已执行|正在执行|已探索|子智能体|子代理)/i;
const SUBAGENT_META_TASK_RE = /\[subagent_meta:[^\]]*task_id=["']([^"']+)["']/i;
const TASK_ID_INLINE_RE = /\btask_id["'\s:=]+([a-z0-9_-]{6,64})/i;
const RUN_ID_INLINE_RE = /\brun_id["'\s:=]+([a-z0-9_-]{6,64})/i;
const MAX_STEP_TEXT_LEN = 2400;
const TITLE_MATCH_MIN_LEN = 6;
const TITLE_MATCH_MAX_LEN = 260;
const LIVE_LINGER_MS = 180000;
const DEFAULT_DEBOUNCE_MS = 150;
function isRawMcpArgumentsStep(el) {
    const txt = (el.textContent || '').trim();
    if (txt.length < 40 || txt.length > 16000)
        return false;
    return (/\bArguments\b/.test(txt) &&
        (/"(?:permission_mode|packetId|allowedPaths|writeDomain|toolSummary)"/.test(txt) || SUBAGENT_TOOL_RE.test(txt)));
}
const FIBER_NESTED_KEYS = ['step', 'toolCall', 'mcpTool', 'invocation', 'item', 'data', 'node'];
function extractHintFromPropsObject(obj) {
    if (!obj || typeof obj !== 'object')
        return null;
    const rawTool = (typeof obj.toolName === 'string' && obj.toolName) ||
        (typeof obj.tool_name === 'string' && obj.tool_name) ||
        (typeof obj.name === 'string' && obj.name) ||
        (typeof obj.tool === 'string' && obj.tool) ||
        '';
    const m = rawTool.match(SUBAGENT_TOOL_RE);
    if (m) {
        const tool = m[1].toLowerCase();
        const summaryHint = (typeof obj.toolSummary === 'string' && obj.toolSummary.trim()) ||
            (typeof obj.summary === 'string' && obj.summary.trim()) ||
            (typeof obj.title === 'string' && obj.title.trim()) ||
            undefined;
        const taskId = (typeof obj.taskId === 'string' && obj.taskId.trim()) ||
            (typeof obj.task_id === 'string' && obj.task_id.trim()) ||
            undefined;
        const runId = (typeof obj.runId === 'string' && obj.runId.trim()) ||
            (typeof obj.run_id === 'string' && obj.run_id.trim()) ||
            undefined;
        return { tool, taskId, runId, summaryHint };
    }
    return null;
}
function extractFiberHint(el) {
    try {
        const rec = el;
        const key = Object.keys(rec).find((k) => k.startsWith('__reactFiber') || k.startsWith('__reactProps') || k.startsWith('__reactInternalInstance'));
        if (!key)
            return null;
        let node = rec[key];
        for (let depth = 0; depth < 10 && node && typeof node === 'object'; depth += 1) {
            const props = (node.memoizedProps ?? node);
            if (props && typeof props === 'object') {
                const direct = extractHintFromPropsObject(props);
                if (direct)
                    return direct;
                for (const nestedKey of FIBER_NESTED_KEYS) {
                    const nested = props[nestedKey];
                    if (!nested || typeof nested !== 'object')
                        continue;
                    const hit = extractHintFromPropsObject(nested);
                    if (hit)
                        return hit;
                    for (const subKey of ['toolCall', 'mcpTool', 'metadata']) {
                        const sub = nested[subKey];
                        const subHit = extractHintFromPropsObject(sub);
                        if (subHit)
                            return subHit;
                    }
                }
            }
            node = node.return;
        }
    }
    catch {
        /* ignore restricted fiber access */
    }
    return null;
}
function normalizeMatchText(text) {
    return text.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').trim();
}
function titlesMatchText(stepText, candidateTitle) {
    const normTitle = normalizeMatchText(candidateTitle);
    if (normTitle.length < TITLE_MATCH_MIN_LEN || normTitle === 'untitled task')
        return false;
    const normStep = normalizeMatchText(stepText);
    if (!normStep)
        return false;
    if (normStep.includes(normTitle))
        return true;
    // Prefix match for summaries truncated in the UI (CJK/English).
    if (normTitle.length >= 8 && normStep.includes(normTitle.slice(0, Math.min(14, normTitle.length))))
        return true;
    const titleTokens = normTitle.split(' ').filter((t) => t.length >= 3);
    if (titleTokens.length < 2)
        return false;
    const stepTokens = new Set(normStep.split(' ').filter((t) => t.length >= 3));
    let matched = 0;
    for (const tok of titleTokens) {
        if (stepTokens.has(tok))
            matched += 1;
    }
    return matched >= 2 && matched / titleTokens.length >= 0.6;
}
function findConversationRoots(doc) {
    const explicit = Array.from(doc.querySelectorAll(CONVERSATION_ROOT_SELECTOR)).filter((el) => !el.closest?.(IGNORED_ANCESTOR_SELECTOR));
    if (explicit.length > 0)
        return explicit;
    const composer = doc.querySelector(COMPOSER_ANCHOR_SELECTOR);
    if (composer && !composer.closest?.(IGNORED_ANCESTOR_SELECTOR)) {
        let cur = composer.parentElement;
        for (let depth = 0; depth < 8 && cur && cur !== doc.body; depth += 1) {
            if (!cur.closest?.(IGNORED_ANCESTOR_SELECTOR) && cur.children.length >= 2) {
                return [cur];
            }
            cur = cur.parentElement;
        }
    }
    return doc.body ? [doc.body] : [];
}
function findTitleMatchedStepCandidates(root, tasks, claimedTaskIds, claimedHosts) {
    const unclaimed = tasks.filter((t) => !claimedTaskIds.has(t.taskId) && normalizeMatchText((0, taskDrawer_1.taskTitle)(t)).length >= TITLE_MATCH_MIN_LEN);
    if (unclaimed.length === 0)
        return [];
    const out = [];
    const all = root.querySelectorAll('div, section, article, li, details, button, summary');
    for (let i = 0; i < all.length; i += 1) {
        const el = all[i];
        if (claimedHosts.has(el) || el.closest?.(IGNORED_ANCESTOR_SELECTOR) || el.closest?.(COMPOSER_ANCHOR_SELECTOR)) {
            continue;
        }
        const text = (el.textContent || '').trim();
        if (text.length < TITLE_MATCH_MIN_LEN || text.length > TITLE_MATCH_MAX_LEN)
            continue;
        const matchedTask = unclaimed.find((t) => !claimedTaskIds.has(t.taskId) && titlesMatchText(text, (0, taskDrawer_1.taskTitle)(t)));
        if (!matchedTask)
            continue;
        let hasMatchingChild = false;
        for (let j = i + 1; j < all.length; j += 1) {
            const child = all[j];
            if (!el.contains(child))
                break;
            const cText = (child.textContent || '').trim();
            if (cText.length >= TITLE_MATCH_MIN_LEN && cText.length <= TITLE_MATCH_MAX_LEN && titlesMatchText(cText, (0, taskDrawer_1.taskTitle)(matchedTask))) {
                hasMatchingChild = true;
                break;
            }
        }
        if (hasMatchingChild)
            continue;
        claimedTaskIds.add(matchedTask.taskId);
        claimedHosts.add(el);
        out.push({ el, task: matchedTask });
    }
    return out;
}
function findLatestThinkingAnchor(root) {
    // Preferred: the explicit thinking collapsible trigger (stable test hook).
    const triggers = root.querySelectorAll(THINKING_TRIGGER_SELECTOR);
    for (let i = triggers.length - 1; i >= 0; i -= 1) {
        const trigger = triggers[i];
        if (trigger.closest?.(IGNORED_ANCESTOR_SELECTOR) || trigger.closest?.(COMPOSER_ANCHOR_SELECTOR))
            continue;
        return trigger;
    }
    const all = root.querySelectorAll('div, section, article, li, details, summary, button');
    let best = null;
    for (let i = all.length - 1; i >= 0; i -= 1) {
        const el = all[i];
        if (el.closest?.(IGNORED_ANCESTOR_SELECTOR) || el.closest?.(COMPOSER_ANCHOR_SELECTOR))
            continue;
        const text = (el.textContent || '').trim();
        if (!text || text.length > 360)
            continue;
        if (THINKING_ANCHOR_RE.test(text)) {
            best = el;
            break;
        }
    }
    return best;
}
function extractTextHint(text) {
    const m = text.match(SUBAGENT_TOOL_RE);
    if (!m)
        return null;
    const tool = m[1].toLowerCase();
    const metaMatch = text.match(SUBAGENT_META_TASK_RE) ?? text.match(TASK_ID_INLINE_RE);
    const runMatch = text.match(RUN_ID_INLINE_RE);
    return {
        tool,
        taskId: metaMatch?.[1],
        runId: runMatch?.[1],
    };
}
function findStepCandidates(root) {
    const out = [];
    const seen = new Set();
    const all = root.querySelectorAll('div, section, article, li, details, button, summary');
    for (let i = 0; i < all.length; i += 1) {
        const el = all[i];
        if (el.closest?.(IGNORED_ANCESTOR_SELECTOR))
            continue;
        const text = (el.textContent || '').trim();
        if (!text || text.length > MAX_STEP_TEXT_LEN)
            continue;
        const hint = extractFiberHint(el) ?? extractTextHint(text);
        if (!hint)
            continue;
        // Prefer the innermost matching step container so we never attach to an outer wrapper.
        let hasMatchingChild = false;
        for (let j = i + 1; j < all.length; j += 1) {
            const candidate = all[j];
            if (!el.contains(candidate))
                break;
            if (candidate.closest?.(IGNORED_ANCESTOR_SELECTOR))
                continue;
            const cText = (candidate.textContent || '').trim();
            if (cText && cText.length <= MAX_STEP_TEXT_LEN && (extractFiberHint(candidate) || extractTextHint(cText))) {
                hasMatchingChild = true;
                break;
            }
        }
        if (hasMatchingChild)
            continue;
        if (!seen.has(el)) {
            seen.add(el);
            out.push({ el, hint });
        }
    }
    return out;
}
function formatElapsed(startedAt, endedAt, nowMs) {
    const startMs = typeof startedAt === 'number' ? startedAt : startedAt ? Date.parse(startedAt) : NaN;
    if (!Number.isFinite(startMs))
        return '';
    const endMs = typeof endedAt === 'number'
        ? endedAt
        : endedAt
            ? Date.parse(endedAt)
            : nowMs;
    const sec = Math.max(0, Math.floor(((Number.isFinite(endMs) ? endMs : nowMs) - startMs) / 1000));
    if (sec < 60)
        return `${sec}s`;
    const min = Math.floor(sec / 60);
    const rem = sec % 60;
    return `${min}m ${String(rem).padStart(2, '0')}s`;
}
function lastThinkingSnippet(thinking) {
    if (!thinking)
        return '';
    const lines = thinking
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
    if (lines.length === 0)
        return '';
    const last = lines[lines.length - 1];
    return last.length > 96 ? `${last.slice(0, 95)}…` : last;
}
function isTaskActive(status) {
    return status === 'running' || status === 'queued';
}
function statusKind(status) {
    const s = String(status || '').toLowerCase();
    if (s === 'running' || s === 'queued')
        return 'running';
    if (s === 'completed' || s === 'done' || s === 'all_done')
        return 'done';
    if (s === 'failed' || s === 'escalated')
        return 'failed';
    return 'muted';
}
function renderStatusIcon(kind) {
    let svg;
    if (kind === 'running') {
        svg =
            '<svg class="agy-inline-spinner" width="14" height="14" viewBox="0 0 16 16" fill="none">' +
                '<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.5" opacity="0.25"/>' +
                '<path d="M13.5 8a5.5 5.5 0 0 0-5.5-5.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>' +
                '</svg>';
    }
    else if (kind === 'done') {
        svg =
            '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' +
                '<circle cx="8" cy="8" r="5.75"/>' +
                '<path d="M5.5 8.25L7.25 10L10.75 6.25"/>' +
                '</svg>';
    }
    else if (kind === 'failed') {
        svg =
            '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' +
                '<circle cx="8" cy="8" r="5.75"/>' +
                '<path d="M8 5.25V8.5"/>' +
                '<circle cx="8" cy="10.75" r="0.6" fill="currentColor" stroke="none"/>' +
                '</svg>';
    }
    else {
        svg =
            '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' +
                '<circle cx="8" cy="8" r="5.75"/>' +
                '<path d="M5.75 8H10.25"/>' +
                '</svg>';
    }
    return `<span class="agy-inline-icon agy-inline-icon--${kind}" aria-hidden="true">${svg}</span>`;
}
function renderChevronIcon() {
    return ('<span class="agy-inline-chevron" aria-hidden="true">' +
        '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M6 4.25L10 8L6 11.75"/>' +
        '</svg>' +
        '</span>');
}
function toolBadgeLabel(tool) {
    if (tool === 'submit_and_wait')
        return 'DAG';
    if (tool === 'swarm_control')
        return 'Swarm';
    return 'Subagent';
}
function createInlineSubagentView(deps) {
    const { doc, win, ipc, onOpenTaskDetail, onAbortTask } = deps;
    const nowFn = deps.now ?? (() => Date.now());
    const debounceMs = Math.max(20, deps.debounceMs ?? DEFAULT_DEBOUNCE_MS);
    let snapshot = null;
    let stopped = false;
    let observer = null;
    let debounceTimer;
    const mountedByHost = new WeakMap();
    const mountedEntries = new Set();
    const liveMountedByTaskId = new Map();
    const liveSeenAtByTaskId = new Map();
    const expandedKeys = new Set();
    const detailCache = new Map();
    const detailLoading = new Set();
    let tickTimer;
    const foldedHosts = new Set();
    const rawGroups = new Map();
    const rawGroupExpanded = new Set();
    const rawGroupShowAll = new Set();
    let rawGroupSeq = 0;
    let liveGroupEl = null;
    let liveGroupAnchor = null;
    let liveGroupExpanded = false;
    let liveGroupShowAll = false;
    let liveGroupLastSig = '';
    function collectTasks(snap) {
        if (!snap)
            return [];
        const list = [];
        const seen = new Set();
        const push = (t) => {
            if (!t || !t.taskId || seen.has(t.taskId))
                return;
            seen.add(t.taskId);
            list.push(t);
        };
        const rawTasks = snap.tasks;
        if (Array.isArray(rawTasks)) {
            for (const t of rawTasks)
                push(t);
        }
        const recentTasks = snap.recentTasks;
        if (Array.isArray(recentTasks)) {
            for (const t of recentTasks)
                push(t);
        }
        return list;
    }
    function resolveBinding(hostEl, hint, tasks, runs, claimedTaskIds, claimedRunIds) {
        if (hint.tool === 'submit_and_wait') {
            const exactRun = hint.runId ? runs.find((r) => r.runId === hint.runId) : undefined;
            const fallbackRun = exactRun ??
                runs.find((r) => !r.done && !claimedRunIds.has(r.runId)) ??
                runs.find((r) => !claimedRunIds.has(r.runId));
            if (!fallbackRun)
                return null;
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
            if (claimedTaskIds.has(task.taskId))
                continue;
            const titleLower = (0, taskDrawer_1.taskTitle)(task).toLowerCase();
            if (titleLower && titleLower !== 'untitled task') {
                if ((summaryLower && (summaryLower.includes(titleLower) || titleLower.includes(summaryLower))) || hostText.includes(titleLower)) {
                    claimedTaskIds.add(task.taskId);
                    return { key: `task:${task.taskId}`, kind: 'task', tool: hint.tool, task };
                }
            }
        }
        // Fallback: match active/most-recent task of the same MCP tool.
        const sameToolActive = tasks.find((t) => !claimedTaskIds.has(t.taskId) && t.tool === hint.tool && isTaskActive(t.status));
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
    async function ensureTaskDetail(taskId) {
        if (stopped || !ipc?.invoke || detailLoading.has(taskId))
            return;
        detailLoading.add(taskId);
        try {
            const res = (await ipc.invoke('hub:get-task', taskId));
            if (res && typeof res === 'object' && res.task) {
                detailCache.set(taskId, res);
            }
        }
        catch {
            /* best-effort detail hydration */
        }
        finally {
            detailLoading.delete(taskId);
            if (!stopped)
                scanNow();
        }
    }
    function renderCardHtml(binding, expanded) {
        const nowMs = nowFn();
        if (binding.kind === 'orchestrator' && binding.run) {
            const run = binding.run;
            const elapsed = formatElapsed(run.createdAt, run.done ? run.updatedAt : undefined, nowMs);
            const pct = run.tasks.total > 0 ? Math.round((run.tasks.done / run.tasks.total) * 100) : 0;
            const kind = statusKind(run.done ? (run.tasks.failed > 0 ? 'failed' : 'done') : 'running');
            const header = `<button type="button" class="agy-inline-head" data-agy-inline-action="toggle" data-status="${kind}" aria-expanded="${expanded ? 'true' : 'false'}">` +
                `${renderStatusIcon(kind)}` +
                `<span class="agy-inline-kind">${(0, types_1.esc)(toolBadgeLabel(binding.tool))}</span>` +
                `<span class="agy-inline-title">Orchestrator Run · ${run.tasks.done}/${run.tasks.total} done</span>` +
                (run.tasks.running > 0 ? `<span class="agy-inline-meta">${run.tasks.running} running</span>` : '') +
                `<span class="agy-inline-right">` +
                (elapsed ? `<span class="agy-inline-elapsed">${(0, types_1.esc)(elapsed)}</span>` : '') +
                `${renderChevronIcon()}` +
                `</span>` +
                `</button>`;
            if (!expanded)
                return header;
            const body = `<div class="agy-inline-body">` +
                `<div class="agy-inline-progress"><div class="agy-inline-progress-bar" style="width:${pct}%"></div></div>` +
                `<div class="agy-inline-meta-row">` +
                `<span>Status: <b>${(0, types_1.esc)(run.status)}</b></span>` +
                `<span>Done: ${run.tasks.done}/${run.tasks.total}</span>` +
                (run.tasks.failed > 0 ? `<span>Failed: ${run.tasks.failed}</span>` : '') +
                (run.tasks.escalated > 0 ? `<span>Escalated: ${run.tasks.escalated}</span>` : '') +
                `</div>` +
                `</div>`;
            return header + body;
        }
        const baseTask = binding.task;
        const detail = detailCache.get(baseTask.taskId);
        const task = detail?.task ?? baseTask;
        const title = (0, taskDrawer_1.taskTitle)(task);
        const providerLabel = task.provider ? (0, types_1.providerDisplayLabel)(task.provider) : '';
        const modelLabel = task.model ? (0, types_1.shortName)(task.model, 24) : '';
        const routePill = [providerLabel, modelLabel].filter(Boolean).join(' · ');
        const thinking = typeof task.thinking === 'string' ? task.thinking.trim() : '';
        const snippet = lastThinkingSnippet(thinking) || (0, taskDrawer_1.taskStatusLabel)(task.status);
        const elapsed = formatElapsed(task.startedAt, task.endedAt, nowMs);
        const active = isTaskActive(task.status);
        const kind = statusKind(task.status);
        const ctxPct = (0, nativeSubagentRows_1.computeTaskContextPct)(task);
        const ctxHtml = ctxPct !== null
            ? `<span class="agy-inline-ctx">${(0, nativeSubagentRows_1.renderContextRingSvg)(ctxPct)}<span>${ctxPct.toFixed(1)}%</span></span>`
            : '';
        const header = `<button type="button" class="agy-inline-head" data-agy-inline-action="toggle" data-status="${kind}" aria-expanded="${expanded ? 'true' : 'false'}">` +
            `${renderStatusIcon(kind)}` +
            `<span class="agy-inline-title">${(0, types_1.esc)(title)}</span>` +
            (routePill ? `<span class="agy-inline-meta">${(0, types_1.esc)(routePill)}</span>` : '') +
            `<span class="agy-inline-snippet">${(0, types_1.esc)(snippet)}</span>` +
            ctxHtml +
            `<span class="agy-inline-right">` +
            (elapsed ? `<span class="agy-inline-elapsed">${(0, types_1.esc)(elapsed)}</span>` : '') +
            `${renderChevronIcon()}` +
            `</span>` +
            `</button>`;
        if (!expanded)
            return header;
        const isLoading = detailLoading.has(baseTask.taskId);
        const thinkingBlock = thinking
            ? `<pre class="agy-inline-thinking">${(0, types_1.esc)(thinking.length > 2000 ? `…${thinking.slice(-2000)}` : thinking)}</pre>`
            : `<div class="agy-inline-empty">${isLoading ? 'Loading subagent thinking…' : 'Thinking process not returned by this provider'}</div>`;
        const rawMessages = Array.isArray(task.messages) ? task.messages : [];
        const recentMessages = rawMessages.slice(-6);
        const messagesBlock = recentMessages.length > 0
            ? `<div class="agy-inline-messages">` +
                recentMessages
                    .map((m) => {
                    const role = typeof m.role === 'string' ? m.role : 'assistant';
                    const text = typeof m.text === 'string' ? m.text.trim() : '';
                    const clipped = text.length > 240 ? `${text.slice(0, 239)}…` : text;
                    return (`<div class="agy-inline-msg">` +
                        `<span class="agy-inline-msg-role">${(0, types_1.esc)(role)}</span>` +
                        `<span class="agy-inline-msg-text">${(0, types_1.esc)(clipped)}</span>` +
                        `</div>`);
                })
                    .join('') +
                `</div>`
            : '';
        const actions = `<div class="agy-inline-actions">` +
            (onOpenTaskDetail
                ? `<button type="button" class="agy-inline-btn" data-agy-inline-action="details" data-agy-task-id="${(0, types_1.esc)(baseTask.taskId)}">Details</button>`
                : '') +
            (active && onAbortTask
                ? `<button type="button" class="agy-inline-btn agy-inline-btn--danger" data-agy-inline-action="abort" data-agy-task-id="${(0, types_1.esc)(baseTask.taskId)}">Stop</button>`
                : '') +
            `</div>`;
        return header + `<div class="agy-inline-body">${thinkingBlock}${messagesBlock}${actions}</div>`;
    }
    function computeSig(binding, expanded) {
        if (binding.kind === 'orchestrator' && binding.run) {
            const r = binding.run;
            return `run|${r.runId}|${r.status}|${r.done ? 1 : 0}|${r.tasks.done}/${r.tasks.total}|${r.tasks.running}|${r.tasks.failed}|${expanded ? 1 : 0}`;
        }
        const t = binding.task;
        const detail = detailCache.get(t.taskId);
        const thinkingLen = (detail?.task?.thinking ?? t.thinking ?? '').length;
        const msgCount = (detail?.task?.messages ?? t.messages ?? []).length;
        const loading = detailLoading.has(t.taskId) ? 1 : 0;
        return `task|${t.taskId}|${t.status}|${t.updatedAt}|${t.provider ?? ''}|${t.model ?? ''}|${thinkingLen}|${msgCount}|${loading}|${expanded ? 1 : 0}`;
    }
    function bindCardEvents(card, binding) {
        card.onclick = (ev) => {
            const target = ev.target;
            const btn = target?.closest?.('[data-agy-inline-action]');
            if (!btn)
                return;
            ev.stopPropagation();
            const action = btn.getAttribute('data-agy-inline-action');
            if (action === 'toggle') {
                if (expandedKeys.has(binding.key)) {
                    expandedKeys.delete(binding.key);
                }
                else {
                    expandedKeys.add(binding.key);
                    if (binding.kind === 'task' && binding.task && !binding.task.thinking && !detailCache.has(binding.task.taskId)) {
                        void ensureTaskDetail(binding.task.taskId);
                    }
                }
                scanNow();
            }
            else if (action === 'details' && binding.task && onOpenTaskDetail) {
                onOpenTaskDetail(binding.task.taskId);
            }
            else if (action === 'abort' && binding.task && onAbortTask) {
                void onAbortTask(binding.task.taskId);
            }
        };
    }
    function cleanupOrphans() {
        for (const entry of [...mountedEntries]) {
            if (!entry.host.isConnected) {
                entry.card.remove();
                mountedByHost.delete(entry.host);
                mountedEntries.delete(entry);
            }
        }
        for (const [taskId, entry] of [...liveMountedByTaskId.entries()]) {
            if (!entry.host.isConnected || !entry.card.isConnected) {
                entry.card.remove();
                liveMountedByTaskId.delete(taskId);
            }
        }
    }
    function mountOrUpdateHostCard(el, binding, tier) {
        const expanded = expandedKeys.has(binding.key);
        const sig = computeSig(binding, expanded);
        let entry = mountedByHost.get(el);
        if (!entry) {
            const card = doc.createElement('div');
            card.className = 'agy-inline-subagent';
            card.setAttribute('data-agy-inline-subagent', '1');
            card.setAttribute('data-agy-inline-tier', String(tier));
            card.setAttribute('data-agy-inline-replaces', '1');
            card.setAttribute('data-agy-inline-key', binding.key);
            if (binding.task)
                card.setAttribute('data-agy-task-id', binding.task.taskId);
            if (isRawMcpArgumentsStep(el)) {
                el.setAttribute('data-agy-subagent-folded', '1');
                foldedHosts.add(el);
            }
            el.after(card);
            entry = { host: el, card, key: binding.key, lastSig: '' };
            mountedByHost.set(el, entry);
            mountedEntries.add(entry);
        }
        if (entry.lastSig !== sig) {
            entry.key = binding.key;
            entry.lastSig = sig;
            entry.card.setAttribute('data-agy-inline-key', binding.key);
            entry.card.setAttribute('data-agy-inline-tier', String(tier));
            entry.card.innerHTML = renderCardHtml(binding, expanded);
        }
        bindCardEvents(entry.card, binding);
        // If this task was previously mounted on the Tier 3 live anchor, remove the duplicate live card.
        if (binding.task) {
            const liveEntry = liveMountedByTaskId.get(binding.task.taskId);
            if (liveEntry) {
                liveEntry.card.remove();
                liveMountedByTaskId.delete(binding.task.taskId);
            }
        }
    }
    function syncActiveTicker(hasActive) {
        if (hasActive && !tickTimer && !stopped) {
            tickTimer = setInterval(() => {
                if (!stopped)
                    scanNow();
            }, 1000);
        }
        else if ((!hasActive || stopped) && tickTimer) {
            clearInterval(tickTimer);
            tickTimer = undefined;
        }
    }
    function scanNow() {
        if (stopped)
            return;
        cleanupOrphans();
        const tasks = collectTasks(snapshot);
        const runs = snapshot?.orchestrator?.runs ?? [];
        if (tasks.length === 0 && runs.length === 0) {
            syncActiveTicker(false);
            return;
        }
        const roots = findConversationRoots(doc);
        if (roots.length === 0) {
            syncActiveTicker(false);
            return;
        }
        ensureObserver(roots[0]);
        const claimedTaskIds = new Set();
        const claimedRunIds = new Set();
        const claimedHosts = new Set();
        // Tier 1: Fiber + explicit MCP tool name / task_id matching
        for (const root of roots) {
            if (root.closest?.(IGNORED_ANCESTOR_SELECTOR))
                continue;
            const candidates = findStepCandidates(root);
            for (const { el, hint } of candidates) {
                const binding = resolveBinding(el, hint, tasks, runs, claimedTaskIds, claimedRunIds);
                if (!binding)
                    continue;
                claimedHosts.add(el);
                mountOrUpdateHostCard(el, binding, 1);
            }
        }
        // Tier 2: Collapsed Antigravity step rows showing toolSummary/title without raw tool name
        for (const root of roots) {
            if (root.closest?.(IGNORED_ANCESTOR_SELECTOR))
                continue;
            const titleHits = findTitleMatchedStepCandidates(root, tasks, claimedTaskIds, claimedHosts);
            for (const { el, task } of titleHits) {
                const toolKind = (SUBAGENT_TOOL_RE.exec(task.tool || '')?.[1]?.toLowerCase() ??
                    'offload_fast_task');
                const binding = {
                    key: `task:${task.taskId}`,
                    kind: 'task',
                    tool: toolKind,
                    task,
                };
                mountOrUpdateHostCard(el, binding, 2);
            }
        }
        // Tier 2.5: Standalone Raw MCP Arguments JSON step scanner
        for (const [hostEl, entry] of [...rawGroups.entries()]) {
            if (!hostEl.isConnected || !entry.groupEl.isConnected) {
                entry.groupEl.remove();
                rawGroups.delete(hostEl);
            }
        }
        for (const root of roots) {
            if (root.closest?.(IGNORED_ANCESTOR_SELECTOR))
                continue;
            const rawCandidates = Array.from(root.querySelectorAll('div, section, article, details')).filter((el) => !claimedHosts.has(el) &&
                !el.closest?.(IGNORED_ANCESTOR_SELECTOR) &&
                isRawMcpArgumentsStep(el));
            const candSet = new Set(rawCandidates);
            // Only fold the tightest MCP step block, never an outer conversation container.
            const tightest = rawCandidates.filter((el) => {
                for (const other of candSet) {
                    if (other !== el && el.contains(other))
                        return false;
                }
                return true;
            });
            const stepRuns = [];
            for (const el of tightest) {
                const lastRun = stepRuns[stepRuns.length - 1];
                if (lastRun && lastRun[lastRun.length - 1].parentElement === el.parentElement) {
                    lastRun.push(el);
                }
                else {
                    stepRuns.push([el]);
                }
            }
            for (const steps of stepRuns) {
                const firstEl = steps[0];
                for (const s of steps) {
                    s.setAttribute('data-agy-subagent-folded', '1');
                    foldedHosts.add(s);
                }
                const items = steps.map((s, i) => {
                    const txt = s.textContent || '';
                    const matchedTask = tasks.find((t) => (t.taskId && txt.includes(t.taskId)) || ((0, taskDrawer_1.taskTitle)(t) && txt.includes((0, taskDrawer_1.taskTitle)(t))));
                    if (matchedTask)
                        return (0, nativeSubagentRows_1.toNativeSubagentRowItem)(matchedTask);
                    const titleLine = txt
                        .split(/\r?\n/)
                        .map((l) => l.trim())
                        .find(Boolean) || 'Subagent Task';
                    return {
                        taskId: `raw:${i}`,
                        title: titleLine.replace(/^(?:Executing|Ran)\s+/i, '').slice(0, 72),
                        status: 'completed',
                        providerLabel: 'Subject Hub',
                        modelLabel: '',
                        badgeText: 'Subject Hub',
                        contextPct: null,
                        isRunning: false,
                    };
                });
                let entry = rawGroups.get(firstEl);
                if (!entry || !entry.groupEl.isConnected) {
                    entry?.groupEl.remove();
                    const groupEl = doc.createElement('div');
                    groupEl.className = 'agy-inline-sa-group';
                    groupEl.setAttribute('data-agy-inline-subagent', '1');
                    groupEl.setAttribute('data-agy-inline-group', '1');
                    groupEl.setAttribute('data-agy-inline-tier', '2.5');
                    const groupId = `inline-raw-mcp-${++rawGroupSeq}`;
                    firstEl.after(groupEl);
                    const created = {
                        groupEl,
                        steps,
                        lastSig: '',
                        groupId,
                    };
                    groupEl.addEventListener('click', (ev) => {
                        const target = ev.target;
                        if (target?.closest?.('[data-agy-sa-toggle-group]')) {
                            if (rawGroupExpanded.has(groupId))
                                rawGroupExpanded.delete(groupId);
                            else
                                rawGroupExpanded.add(groupId);
                            scanNow();
                            return;
                        }
                        if (target?.closest?.('[data-agy-sa-show-all]')) {
                            rawGroupShowAll.add(groupId);
                            scanNow();
                            return;
                        }
                        const openBtn = target?.closest?.('[data-agy-sa-open]');
                        if (openBtn) {
                            const tid = openBtn.getAttribute('data-agy-sa-open');
                            if (!tid)
                                return;
                            if (tid.startsWith('raw:')) {
                                const stepEl = created.steps[Number(tid.slice(4))];
                                if (stepEl) {
                                    if (stepEl.getAttribute('data-agy-raw-open') === '1') {
                                        stepEl.removeAttribute('data-agy-raw-open');
                                    }
                                    else {
                                        stepEl.setAttribute('data-agy-raw-open', '1');
                                    }
                                }
                            }
                            else {
                                onOpenTaskDetail?.(tid);
                            }
                        }
                    });
                    rawGroups.set(firstEl, created);
                    entry = created;
                }
                else {
                    entry.steps = steps;
                }
                const activeEntry = entry;
                const sig = items.map((it) => `${it.taskId}:${it.status}:${it.title}:${it.contextPct ?? ''}`).join('|') +
                    `|${rawGroupExpanded.has(activeEntry.groupId) ? 1 : 0}|${rawGroupShowAll.has(activeEntry.groupId) ? 1 : 0}`;
                if (activeEntry.lastSig !== sig) {
                    activeEntry.lastSig = sig;
                    activeEntry.groupEl.innerHTML = (0, nativeSubagentRows_1.renderNativeSubagentGroup)({
                        groupId: activeEntry.groupId,
                        heading: 'Subagent Tasks',
                        items,
                        expanded: rawGroupExpanded.has(activeEntry.groupId),
                        showAll: rawGroupShowAll.has(activeEntry.groupId),
                        maxVisible: 6,
                    });
                }
            }
        }
        // Tier 3: Live thinking-block anchor for running/queued tasks (and recently completed tasks that were shown live)
        const nowMs = nowFn();
        const liveCandidates = tasks.filter((t) => {
            if (claimedTaskIds.has(t.taskId))
                return false;
            if (isTaskActive(t.status)) {
                liveSeenAtByTaskId.set(t.taskId, nowMs);
                return true;
            }
            const seenAt = liveSeenAtByTaskId.get(t.taskId);
            if (seenAt !== undefined) {
                const endMs = t.endedAt ? Date.parse(String(t.endedAt)) : seenAt;
                if (Number.isFinite(endMs) && nowMs - endMs <= LIVE_LINGER_MS) {
                    return true;
                }
                liveSeenAtByTaskId.delete(t.taskId);
            }
            return false;
        });
        const liveIds = new Set(liveCandidates.map((t) => t.taskId));
        for (const [tid, entry] of [...liveMountedByTaskId.entries()]) {
            if (!liveIds.has(tid)) {
                entry.card.remove();
                liveMountedByTaskId.delete(tid);
            }
        }
        if (liveCandidates.length === 0) {
            liveGroupEl?.remove();
            liveGroupEl = null;
            liveGroupAnchor = null;
            liveGroupLastSig = '';
        }
        else {
            const anchor = findLatestThinkingAnchor(roots[0]);
            if (anchor) {
                const items = liveCandidates.slice(0, 12).map(nativeSubagentRows_1.toNativeSubagentRowItem);
                const sig = items.map((i) => `${i.taskId}:${i.status}:${i.contextPct ?? ''}`).join('|') +
                    `|${liveGroupExpanded ? 1 : 0}|${liveGroupShowAll ? 1 : 0}`;
                if (!liveGroupEl || liveGroupAnchor !== anchor || !liveGroupEl.isConnected) {
                    liveGroupEl?.remove();
                    const groupEl = doc.createElement('div');
                    groupEl.className = 'agy-inline-sa-group';
                    groupEl.setAttribute('data-agy-inline-subagent', '1');
                    groupEl.setAttribute('data-agy-inline-live', '1');
                    groupEl.setAttribute('data-agy-inline-group', '1');
                    groupEl.setAttribute('data-agy-inline-tier', '3');
                    anchor.after(groupEl);
                    liveGroupEl = groupEl;
                    liveGroupAnchor = anchor;
                    liveGroupLastSig = '';
                    groupEl.addEventListener('click', (ev) => {
                        const target = ev.target;
                        if (target?.closest?.('[data-agy-sa-toggle-group]')) {
                            liveGroupExpanded = !liveGroupExpanded;
                            scanNow();
                            return;
                        }
                        if (target?.closest?.('[data-agy-sa-show-all]')) {
                            liveGroupShowAll = true;
                            scanNow();
                            return;
                        }
                        const openBtn = target?.closest?.('[data-agy-sa-open]');
                        if (openBtn) {
                            const tid = openBtn.getAttribute('data-agy-sa-open');
                            if (tid)
                                onOpenTaskDetail?.(tid);
                        }
                    });
                }
                const groupElRef = liveGroupEl;
                if (groupElRef) {
                    groupElRef.setAttribute('data-agy-task-id', liveCandidates[0].taskId);
                    if (liveGroupLastSig !== sig) {
                        liveGroupLastSig = sig;
                        groupElRef.innerHTML = (0, nativeSubagentRows_1.renderNativeSubagentGroup)({
                            groupId: 'inline-thinking-tasks',
                            heading: 'Subagent Tasks',
                            items,
                            expanded: liveGroupExpanded,
                            showAll: liveGroupShowAll,
                            maxVisible: 6,
                        });
                    }
                }
            }
        }
        syncActiveTicker(tasks.some((t) => isTaskActive(t.status)) || runs.some((r) => !r.done));
    }
    function scheduleScan() {
        if (stopped)
            return;
        if (debounceTimer)
            clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
            debounceTimer = undefined;
            scanNow();
        }, debounceMs);
    }
    let observedRoot = null;
    function ensureObserver(root) {
        if (stopped || observedRoot === root)
            return;
        const MO = win.MutationObserver;
        if (typeof MO !== 'function')
            return;
        try {
            observer?.disconnect();
        }
        catch {
            /* ignore */
        }
        observer = new MO((records) => {
            for (const rec of records) {
                const target = rec.target;
                if (target?.closest?.(IGNORED_ANCESTOR_SELECTOR))
                    continue;
                scheduleScan();
                return;
            }
        });
        observer.observe(root, { childList: true, subtree: true });
        observedRoot = root;
    }
    return {
        updateSnapshot(next) {
            snapshot = next;
            if (!stopped)
                scanNow();
        },
        scanNow,
        destroy() {
            stopped = true;
            if (debounceTimer)
                clearTimeout(debounceTimer);
            debounceTimer = undefined;
            if (tickTimer)
                clearInterval(tickTimer);
            tickTimer = undefined;
            try {
                observer?.disconnect();
            }
            catch {
                /* ignore disconnect error */
            }
            observer = null;
            observedRoot = null;
            for (const entry of [...mountedEntries]) {
                entry.card.remove();
                mountedByHost.delete(entry.host);
                mountedEntries.delete(entry);
            }
            for (const entry of [...liveMountedByTaskId.values()]) {
                entry.card.remove();
            }
            liveMountedByTaskId.clear();
            liveSeenAtByTaskId.clear();
            liveGroupEl?.remove();
            liveGroupEl = null;
            liveGroupAnchor = null;
            for (const el of foldedHosts) {
                el.removeAttribute('data-agy-subagent-folded');
                el.removeAttribute('data-agy-raw-open');
            }
            foldedHosts.clear();
            expandedKeys.clear();
            detailCache.clear();
            detailLoading.clear();
        },
    };
}
//# sourceMappingURL=inlineSubagentView.js.map