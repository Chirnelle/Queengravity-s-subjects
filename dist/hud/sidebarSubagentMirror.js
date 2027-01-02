"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.findNativeSubagentsAnchor = findNativeSubagentsAnchor;
exports.selectSidebarSubagentTasks = selectSidebarSubagentTasks;
exports.createSidebarSubagentMirror = createSidebarSubagentMirror;
const nativeSubagentRows_1 = require("./nativeSubagentRows");
const MIRROR_CLASS = 'agy-sidebar-sa-mirror';
const MIRROR_ATTR = 'data-agy-sidebar-subagents';
const ANCHOR_EXCLUDE_SELECTOR = '.agy-hub-root, #agy-deepseek-hud, #agy-deepseek-popover, [data-agy-inline-subagent], ' +
    '[data-agy-subagent-pane], [data-agy-sidebar-subagents]';
const SUBAGENTS_HEADER_RE = /^Subagents\s*\d*$/i;
const SIDEBAR_FALLBACK_SELECTOR = 'aside, nav, [data-testid*="sidebar"]';
const MAX_HEADER_TEXT_LEN = 24;
const MAX_SECTION_CHILDREN = 4;
const MAX_SECTION_HEIGHT = 900;
const DEFAULT_DEBOUNCE_MS = 150;
const MAX_TASKS = 20;
const MAX_VISIBLE_ROWS = 6;
const GROUP_ID = 'sidebar-subagents';
const GROUP_HEADING = 'Subagent Tasks';
function isElementLike(node) {
    return !!node && typeof node.closest === 'function';
}
function safeHeight(el) {
    if (typeof el.getBoundingClientRect !== 'function')
        return 0;
    const rect = el.getBoundingClientRect();
    return rect && typeof rect.height === 'number' && Number.isFinite(rect.height) ? rect.height : 0;
}
/**
 * Locates the native sidebar "Subagents" header (or its small section wrapper)
 * while ignoring anything rendered by the hub itself.
 */
function findNativeSubagentsAnchor(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function')
        return null;
    const candidates = doc.querySelectorAll('button, [role="button"], summary, div');
    for (let i = 0; i < candidates.length; i += 1) {
        const el = candidates[i];
        const rawText = el.textContent ?? '';
        const text = rawText.trim().replace(/\s+/g, ' ');
        if (!text || text.length > MAX_HEADER_TEXT_LEN)
            continue;
        if (!SUBAGENTS_HEADER_RE.test(text))
            continue;
        if (isElementLike(el) && el.closest(ANCHOR_EXCLUDE_SELECTOR))
            continue;
        const parent = el.parentElement;
        if (parent && parent.children.length <= MAX_SECTION_CHILDREN && safeHeight(parent) < MAX_SECTION_HEIGHT) {
            return parent;
        }
        return el;
    }
    // Fallback: no native "Subagents" header rendered (e.g. pure Subject Harness
    // conversations). Anchor onto the left sidebar container itself instead.
    const containers = doc.querySelectorAll(SIDEBAR_FALLBACK_SELECTOR);
    for (let i = 0; i < containers.length; i += 1) {
        const container = containers[i];
        if (!isElementLike(container))
            continue;
        if (container.closest(ANCHOR_EXCLUDE_SELECTOR))
            continue;
        if (typeof container.getBoundingClientRect !== 'function')
            continue;
        const rect = container.getBoundingClientRect();
        if (!rect || !Number.isFinite(rect.width) || !Number.isFinite(rect.height))
            continue;
        if (rect.width < 150 || rect.width > 440)
            continue;
        if (rect.height < 200)
            continue;
        const lastChild = container.lastElementChild;
        return lastChild || container;
    }
    return null;
}
function isActiveTask(task) {
    return task.status === 'running' || task.status === 'queued';
}
function taskTime(task) {
    const raw = task.updatedAt || task.startedAt || '';
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : 0;
}
/** Active (running/queued) tasks first, then newest activity first; capped at 20. */
function selectSidebarSubagentTasks(snapshot) {
    const tasks = snapshot?.state?.tasks ?? [];
    if (!Array.isArray(tasks) || tasks.length === 0)
        return [];
    return tasks
        .slice()
        .sort((a, b) => {
        const aRank = isActiveTask(a) ? 0 : 1;
        const bRank = isActiveTask(b) ? 0 : 1;
        if (aRank !== bRank)
            return aRank - bRank;
        return taskTime(b) - taskTime(a);
    })
        .slice(0, MAX_TASKS);
}
function createSidebarSubagentMirror(deps) {
    const doc = deps.doc;
    const win = deps.win;
    const debounceMs = typeof deps.debounceMs === 'number' && Number.isFinite(deps.debounceMs) && deps.debounceMs >= 0
        ? deps.debounceMs
        : DEFAULT_DEBOUNCE_MS;
    let snapshot = null;
    let expanded = false; // folded by default
    let showAll = false;
    let mountedEl = null;
    let anchorHost = null;
    let lastSig = '';
    let destroyed = false;
    let observer = null;
    let debounceTimer = null;
    const setTimer = (fn, ms) => {
        if (win && typeof win.setTimeout === 'function')
            return win.setTimeout(fn, ms);
        return setTimeout(fn, ms);
    };
    const clearTimer = (id) => {
        if (win && typeof win.clearTimeout === 'function')
            win.clearTimeout(id);
        else
            clearTimeout(id);
    };
    const unmountMounted = () => {
        if (mountedEl) {
            const parent = mountedEl.parentNode;
            if (parent)
                parent.removeChild(mountedEl);
            else if (typeof mountedEl.remove === 'function')
                mountedEl.remove();
            mountedEl = null;
        }
        anchorHost = null;
        lastSig = '';
    };
    const computeSignature = (items, selectedTaskId) => JSON.stringify({
        rows: items.map((item) => [
            item.taskId,
            item.status,
            item.title,
            item.badgeText,
            item.contextPct,
            item.startedAt ?? '',
            item.endedAt ?? '',
        ]),
        expanded,
        showAll,
        selectedTaskId,
    });
    const renderIntoTarget = (target, tasks) => {
        const items = tasks.map(nativeSubagentRows_1.toNativeSubagentRowItem);
        const selectedTaskId = deps.getSelectedTaskId ? deps.getSelectedTaskId() ?? null : null;
        const sig = computeSignature(items, selectedTaskId);
        if (sig === lastSig)
            return;
        lastSig = sig;
        target.innerHTML = (0, nativeSubagentRows_1.renderNativeSubagentGroup)({
            groupId: GROUP_ID,
            heading: GROUP_HEADING,
            items,
            expanded,
            showAll,
            maxVisible: MAX_VISIBLE_ROWS,
            selectedTaskId,
        });
    };
    const handleClick = (ev) => {
        const target = ev.target;
        if (!isElementLike(target))
            return;
        const toggle = target.closest('[data-agy-sa-toggle-group]');
        if (toggle) {
            if (typeof ev.preventDefault === 'function')
                ev.preventDefault();
            expanded = !expanded;
            if (!expanded)
                showAll = false;
            scanNow();
            return;
        }
        const showAllBtn = target.closest('[data-agy-sa-show-all]');
        if (showAllBtn) {
            if (typeof ev.preventDefault === 'function')
                ev.preventDefault();
            showAll = true;
            scanNow();
            return;
        }
        const openBtn = target.closest('[data-agy-sa-open]');
        if (openBtn) {
            if (typeof ev.preventDefault === 'function')
                ev.preventDefault();
            const taskId = openBtn.getAttribute('data-agy-sa-open') ?? '';
            if (taskId && typeof deps.onOpenTask === 'function')
                deps.onOpenTask(taskId);
            scanNow();
        }
    };
    const ensureObserver = () => {
        if (destroyed || observer)
            return;
        const ObserverCtor = win.MutationObserver;
        const body = doc.body;
        if (!ObserverCtor || !body)
            return;
        observer = new ObserverCtor((records) => {
            let relevant = false;
            for (let i = 0; i < records.length; i += 1) {
                const record = records[i];
                const targetNode = record.target;
                if (mountedEl && targetNode && (targetNode === mountedEl || mountedEl.contains(targetNode))) {
                    continue;
                }
                const added = record.addedNodes ? Array.from(record.addedNodes) : [];
                if (mountedEl && added.length > 0 && added.every((node) => node === mountedEl || mountedEl === null)) {
                    continue;
                }
                relevant = true;
                break;
            }
            if (relevant)
                scheduleScan();
        });
        observer.observe(body, { childList: true, subtree: true });
    };
    const scheduleScan = () => {
        if (destroyed)
            return;
        if (debounceTimer !== null)
            clearTimer(debounceTimer);
        debounceTimer = setTimer(() => {
            debounceTimer = null;
            scanNow();
        }, debounceMs);
    };
    function scanNow() {
        if (destroyed)
            return;
        ensureObserver();
        const tasks = selectSidebarSubagentTasks(snapshot);
        if (tasks.length === 0) {
            unmountMounted();
            return;
        }
        const anchor = findNativeSubagentsAnchor(doc);
        if (!anchor) {
            unmountMounted();
            return;
        }
        if (!mountedEl || anchorHost !== anchor || !mountedEl.isConnected) {
            unmountMounted();
            const el = doc.createElement('div');
            el.className = MIRROR_CLASS;
            el.setAttribute(MIRROR_ATTR, '1');
            el.addEventListener('click', handleClick);
            if (typeof anchor.after === 'function')
                anchor.after(el);
            else if (anchor.parentNode)
                anchor.parentNode.insertBefore(el, anchor.nextSibling);
            mountedEl = el;
            anchorHost = anchor;
        }
        if (!mountedEl)
            return;
        renderIntoTarget(mountedEl, tasks);
    }
    ensureObserver();
    return {
        updateSnapshot(next) {
            if (destroyed)
                return;
            snapshot = next ?? null;
            ensureObserver();
            scanNow();
        },
        scanNow,
        destroy() {
            if (destroyed)
                return;
            destroyed = true;
            if (debounceTimer !== null) {
                clearTimer(debounceTimer);
                debounceTimer = null;
            }
            if (observer) {
                try {
                    observer.disconnect();
                }
                catch {
                    /* ignore disconnect failures */
                }
                observer = null;
            }
            unmountMounted();
            snapshot = null;
            expanded = false;
            showAll = false;
        },
    };
}
//# sourceMappingURL=sidebarSubagentMirror.js.map