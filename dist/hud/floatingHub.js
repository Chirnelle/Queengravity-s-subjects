"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.createFloatingHub = createFloatingHub;
const styles_1 = require("./styles");
const capsuleView_1 = require("./capsuleView");
const providerCards_1 = require("./providerCards");
const iconHydrator_1 = require("./iconHydrator");
const taskDrawer_1 = require("./taskDrawer");
const inlineSubagentView_1 = require("./inlineSubagentView");
const sidebarSubagentMirror_1 = require("./sidebarSubagentMirror");
const subagentDetailPane_1 = require("./subagentDetailPane");
const themeSampler_1 = require("./themeSampler");
const sourceDock_1 = require("./sourceDock");
const liveMotion_1 = require("./liveMotion");
const overviewPanel_1 = require("./overviewPanel");
const sessionBinding_1 = require("./sessionBinding");
const capsuleLiveDriver_1 = require("./capsuleLiveDriver");
const analyticsPopover_1 = require("./analyticsPopover");
const types_1 = require("./types");
function createFloatingHub(deps) {
    const { ipc, document: doc, window: win } = deps;
    const nowFn = deps.now ?? (() => Date.now());
    // Resolve DOM globals off the injected window so the preload never touches
    // bare globals that may be absent inside a sandboxed vm context.
    const getComputedStyleFn = (el) => win.getComputedStyle(el);
    const MutationObserverCtor = typeof win.MutationObserver === 'function' ? win.MutationObserver : undefined;
    const ResizeObserverCtor = typeof win.ResizeObserver === 'function'
        ? win.ResizeObserver
        : undefined;
    const AbortControllerCtor = typeof win.AbortController === 'function'
        ? win.AbortController
        : undefined;
    // v28 T2 fallback cadences used only in revisioned push mode.
    const MODERN_FALLBACK_OPEN_MS = 20000;
    const MODERN_FALLBACK_CLOSED_MS = 45000;
    const TRACKER_INTERVAL_MS = 250;
    const OPACITY_CHECK_INTERVAL_MS = 5000;
    let badge = null;
    let popover = null;
    let analyticsPopover = null;
    let stopped = false;
    let activeSessionId = null;
    let hudScopeMode = 'global';
    let sessionBinder = null;
    let providerSearchQuery = '';
    let connectionCheckBusy = false;
    let connectionCheckModal = null;
    let groupModalOpen = false;
    let swarmModalOpen = false;
    let groupModalQuery = '';
    let groupBatchStatus = '';
    let groupSelectedIds = [];
    let groupDraftName = 'free-pool';
    let groupProbeStatus = {};
    let groupDispatchTasks = '';
    let groupHoverTip = null;
    let groupHoverTipTarget = null;
    let freeBatchStatus = '';
    let providerAuthBusy = null;
    let providerAuthStatus = {};
    const effectiveScopeSessionId = () => hudScopeMode === 'session' ? activeSessionId : null;
    const withSessionScope = (payload) => {
        const sid = effectiveScopeSessionId();
        return sid ? { ...payload, sessionId: sid } : payload;
    };
    let firstSeen = 0;
    let latestStats = null;
    let snapshot = null;
    const effectiveArchitectureMode = () => {
        const sid = effectiveScopeSessionId();
        const sessionMode = sid
            ? snapshot?.state?.sessionSettings?.[sid]?.architecture?.mode
            : undefined;
        return String(sessionMode ?? snapshot?.state?.architecture?.mode ?? 'demiurge').trim().toLowerCase();
    };
    let currentTheme = 'light';
    let flashEvent = null;
    let flashTimer;
    let subagentConfig = null;
    let configFetchedAt = 0;
    let selectedProviderId = 'deepseek';
    const iconHydrator = (0, iconHydrator_1.createIconHydrator)(ipc);
    let lastRequestKey = '';
    let lastAutoRefresh = 0;
    let liveRefreshTimer;
    let statsInFlight = false;
    let hubStateInFlight = false;
    let hubStatePromise = null;
    let popoverDirty = true;
    let popoverRenderedOnce = false;
    let lastPanelHtml = null;
    let lastDockHtml = null;
    let lastCapsuleLabelHtml = null;
    let lastThemeSampleKey = '';
    let lastLiveRefreshAt = nowFn();
    let cooldownActiveLast = false;
    let positionBadgeCalls = 0;
    let renderBadgeCalls = 0;
    let renderPopoverCalls = 0;
    let leafWrites = 0;
    let popoverHtmlBuilds = 0;
    let liveDeltaApplied = 0;
    let lastRenderKey = '';
    let statsFreshFromSnapshotAt = 0;
    let freeAuthDismissedSessionId = null;
    let freeAuthAutoOpenKey = '';
    let freeAuthCountdownTimer;
    let openPopoverImpl = null;
    // Live-delta subscription, visual/cooldown caches, leaf DOM cache, and live motion driver.
    let lastLiveDeltaRevision = 0;
    let deltaSubscribed = false;
    let deltaUnsubscribe = null;
    let liveMotion = null;
    let capsuleFrameRev = 0;
    let capsuleLiveDriver = null;
    let inlineSubagentView = null;
    let sidebarSubagentMirror = null;
    let subagentDetailPane = null;
    let lastAnimationFrames = 0;
    let lastLiveMotionPausedReason = 'idle';
    let liveMotionAttachDirty = false;
    let closedPopoverRenderBudget = 0;
    let taskDetailState = null;
    let visualCache = null;
    let visualCacheValidUntil = Number.POSITIVE_INFINITY;
    let visualCacheDirty = true;
    let cooldownSigCache = '';
    let cooldownSigValidUntil = Number.POSITIVE_INFINITY;
    let cooldownSigDirty = true;
    let capsuleCache = null;
    let mountedShell = null;
    let lastPopoverStructureSig = '';
    let cachedDock = null;
    let cachedKeystone = null;
    let cachedKeystoneDots = null;
    let cachedKeystonePill = null;
    let cachedDockButtons = [];
    let cachedHeaderPill = null;
    let cachedOverviewHeadRate = null;
    let cachedProviderName = null;
    let cachedProviderHeadRate = null;
    let cachedProviderHeadDot = null;
    let cachedHeroValue = null;
    let cachedHeroLabel = null;
    let cachedMetricsCards = {};
    let cachedProviderRows = [];
    let cachedTaskRows = [];
    // v28 — lifecycle / event-driven positioning / push-mode state.
    let revisionedHub = false;
    let lifecycleAbort = null;
    let rootAbort = null;
    let manualLifecycleCleanup = null;
    let trackerTimer;
    let resizeObserver = null;
    let themeMq = null;
    let themeMqHandler = null;
    let cachedComposer = null;
    let lastComposerScanAt = Number.NEGATIVE_INFINITY;
    let composerLayerCache = null;
    let windowFocused = true;
    let lastHubStateAt = nowFn();
    let lastResumeRefreshAt = 0;
    let activeCooldownKeyLast = '';
    let mutationObserver = null;
    let observerTimer;
    let themeObserver = null;
    let themeTimer;
    // contract_v2 §6 — analytics + collapsible stats state.
    let analyticsRange = 'week';
    let analyticsMetric = 'tokens';
    let analyticsSeries = null;
    let analyticsLoading = false;
    let statsExpanded = false;
    let analyticsRequestSeq = 0;
    // Contract UI v3.4 §3.2 — unified metrics card range (Today | Yesterday | 7D | 30D).
    let metricRange = 'today';
    // WorkBuddy v2 thin HUD state (event-driven, zero polling).
    let workbuddySnapshot = null;
    // Contract v1 §F — per-source WorkBuddy snapshots, login banners and timers (CN/INTL independent).
    let workbuddySnapshots = {};
    let wbModelDropdownOpen = false;
    let wbEditingModelId = null;
    let wbLoginModalOpen = false;
    let wbLoginStatus = null;
    let wbLoginStatusKind = null;
    let wbLoginPendingEdition = null;
    let wbLoginStatusTimer;
    let wbLoginStatusBySource = {};
    let wbLoginTimers = {};
    let wbLoginPendingEditionBySource = {};
    let addProviderOpen = false;
    let addProviderKind = 'api';
    let addProviderDraft = {};
    let addProviderApiFormat = 'auto';
    let addProviderDiscoveredModels = [];
    let addProviderSelectedModels = [];
    let addProviderFetching = false;
    let addProviderFetchError = '';
    let providerFetchStatus = null;
    let providerPricingStatus = null;
    let providerPriceEditOpen = false;
    let providerPriceEditModelId = '';
    let providerContextMenu = null;
    let priorityModalOpen = false;
    let lowPrivacyStatus = '';
    let traeWorkerBusy = false;
    let traeWorkerStatusText = '';
    let providerConnectionTests = {};
    function activeWorkbuddySourceId() {
        return (0, types_1.resolveHudActiveWorkbuddySource)(snapshot, selectedProviderId);
    }
    function shouldUsePerSourceWorkbuddy() {
        if (selectedProviderId === types_1.WORKBUDDY_SOURCE_CN || selectedProviderId === types_1.WORKBUDDY_SOURCE_INTL) {
            return true;
        }
        return Boolean(snapshot?.workbuddySources ||
            snapshot?.state?.workbuddySources ||
            snapshot?.workbuddyActiveSource ||
            snapshot?.state?.workbuddyActiveSource);
    }
    function wbIncludeSource(sourceId, rawProviderId) {
        if (shouldUsePerSourceWorkbuddy())
            return true;
        if (sourceId === types_1.WORKBUDDY_SOURCE_INTL)
            return true;
        if (rawProviderId === types_1.WORKBUDDY_SOURCE_CN || rawProviderId === types_1.WORKBUDDY_SOURCE_INTL)
            return true;
        return false;
    }
    function isValidWorkbuddyV2Snapshot(res) {
        return Boolean(res && res.success !== false && (res.quad || res.models || res.freeQuota));
    }
    function applyWorkbuddyV2Snapshot(sourceId, res) {
        if (!isValidWorkbuddyV2Snapshot(res))
            return false;
        workbuddySnapshots = { ...workbuddySnapshots, [sourceId]: res };
        if (sourceId === types_1.WORKBUDDY_SOURCE_CN)
            workbuddySnapshot = res;
        return true;
    }
    const getMergedPriorityOrder = () => {
        const providers = snapshot?.providers || [];
        const saved = snapshot?.state?.providerPriority?.order || [];
        const visibleIds = new Set(providers.map((p) => p.id));
        const out = [];
        const seen = new Set();
        for (const id of saved) {
            if (visibleIds.has(id) && !seen.has(id)) {
                seen.add(id);
                out.push(id);
            }
        }
        for (const p of providers) {
            if (!seen.has(p.id)) {
                seen.add(p.id);
                out.push(p.id);
            }
        }
        return out;
    };
    /* ------------------------------ geometry ------------------------------ */
    const COMPOSER_HOST_SELECTOR = '[data-testid="agent-input-box"], .no-focus-agent-input';
    const COMPOSER_EDITOR_SELECTOR = 'textarea, [contenteditable="true"], [role="textbox"]';
    const IGNORED_COMPOSER_ANCESTOR = '.agy-hub-root, #agy-deepseek-hud, #agy-deepseek-popover, [data-agy-inline-subagent], [data-agy-subagent-pane], [data-agy-sidebar-subagents], [role="dialog"]';
    const isUsableComposerRect = (rect, vh) => rect.width >= 160 && rect.height >= 20 && rect.bottom >= vh * 0.25;
    const isSubagentComposerElement = (el) => {
        if (el.closest?.('[data-agy-subagent-pane], [data-agy-sidebar-subagents]'))
            return true;
        const hint = (el.getAttribute('placeholder') ||
            el.getAttribute('aria-label') ||
            el.getAttribute('data-placeholder') ||
            el.textContent ||
            '').trim();
        if (/message\s+subagent/i.test(hint))
            return true;
        const shell = el.closest?.(COMPOSER_HOST_SELECTOR) || el.parentElement;
        if (shell && /message\s+subagent/i.test(shell.textContent || ''))
            return true;
        const winWidth = win.innerWidth;
        let ancestor = el.parentElement;
        for (let depth = 0; ancestor && depth < 6; depth += 1) {
            const rect = ancestor.getBoundingClientRect();
            const text = ancestor.textContent || '';
            if (rect.width < winWidth * 0.55 &&
                (text.includes('Message from Parent Agent') || text.includes('Full View'))) {
                return true;
            }
            ancestor = ancestor.parentElement;
        }
        return false;
    };
    const findComposer = () => {
        const vh = win.innerHeight;
        // Priority 1: real Antigravity chat composer input inside `[data-testid="agent-input-box"]` / `.no-focus-agent-input`.
        try {
            const shells = doc.querySelectorAll(COMPOSER_HOST_SELECTOR);
            let bestPrimary = null;
            let bestPrimaryScore = -1;
            for (let i = 0; i < shells.length; i++) {
                const shell = shells[i];
                if (shell.closest?.(IGNORED_COMPOSER_ANCESTOR))
                    continue;
                const inner = shell.matches?.(COMPOSER_EDITOR_SELECTOR)
                    ? shell
                    : shell.querySelector(COMPOSER_EDITOR_SELECTOR);
                if (!inner)
                    continue;
                if (isSubagentComposerElement(inner))
                    continue;
                const rect = inner.getBoundingClientRect();
                if (!isUsableComposerRect(rect, vh))
                    continue;
                const cs = getComputedStyleFn(inner);
                if (cs.display === 'none' || cs.visibility === 'hidden')
                    continue;
                const score = rect.bottom * 1000 + Math.min(rect.width, 900);
                if (score > bestPrimaryScore) {
                    bestPrimaryScore = score;
                    bestPrimary = inner;
                }
            }
            if (bestPrimary)
                return bestPrimary;
        }
        catch {
            /* fall through to generic scan */
        }
        // Priority 2: fallback for minimal DOM fixtures — prefer bottom-most visible input, excluding HUD/dialogs/editors.
        let best = null;
        let bestScore = -1;
        const candidates = doc.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]');
        for (let i = 0; i < candidates.length; i++) {
            const el = candidates[i];
            if (el.closest?.(IGNORED_COMPOSER_ANCESTOR))
                continue;
            if (isSubagentComposerElement(el))
                continue;
            if (el.closest?.('.monaco-editor, .xterm, [data-testid="conversation-view"] [role="article"]'))
                continue;
            const rect = el.getBoundingClientRect();
            if (rect.width < 200 || rect.height < 24)
                continue;
            if (rect.bottom < vh * 0.3)
                continue;
            const cs = getComputedStyleFn(el);
            if (cs.display === 'none' || cs.visibility === 'hidden')
                continue;
            const score = rect.bottom * 1000 + Math.min(rect.width, 800);
            if (score > bestScore) {
                bestScore = score;
                best = el;
            }
        }
        return best;
    };
    const getComposer = (now = nowFn(), forceScan = false) => {
        if (forceScan) {
            cachedComposer = findComposer();
            lastComposerScanAt = now;
            return cachedComposer;
        }
        if (cachedComposer && !cachedComposer.isConnected)
            cachedComposer = null;
        if (!cachedComposer) {
            if (now - lastComposerScanAt >= 500) {
                cachedComposer = findComposer();
                lastComposerScanAt = now;
            }
            return cachedComposer;
        }
        // Keep locked onto a connected, visible composer inside the real input shell so
        // fast thinking DOM churn never causes the capsule to jump to another node.
        if (now - lastComposerScanAt >= 500) {
            const vh = win.innerHeight;
            const curRect = cachedComposer.getBoundingClientRect();
            const lockedInShell = Boolean(cachedComposer.matches?.(COMPOSER_EDITOR_SELECTOR) &&
                cachedComposer.closest?.(COMPOSER_HOST_SELECTOR));
            if (!lockedInShell || !isUsableComposerRect(curRect, vh)) {
                const next = findComposer();
                if (next)
                    cachedComposer = next;
            }
            lastComposerScanAt = now;
        }
        return cachedComposer;
    };
    const clearIconCache = () => {
        try {
            const theme = iconHydrator.getTheme();
            const flipped = theme === 'dark' ? 'light' : 'dark';
            iconHydrator.setTheme(flipped);
            iconHydrator.setTheme(theme);
        }
        catch {
            /* cache reset is best-effort */
        }
    };
    const applyTheme = () => {
        let mode = currentTheme;
        try {
            const sampled = (0, themeSampler_1.sampleAntigravityTheme)(doc, win, getComposer(nowFn()), getComputedStyleFn);
            mode = sampled.mode;
            currentTheme = mode;
            const sampleKey = [
                sampled.mode,
                sampled.panelBg,
                sampled.surfaceBg,
                sampled.border,
                sampled.text,
                sampled.muted,
                sampled.accent,
            ].join('|');
            if (sampleKey !== lastThemeSampleKey) {
                lastThemeSampleKey = sampleKey;
                (0, themeSampler_1.applySampledTheme)([badge, popover, analyticsPopover], sampled);
            }
            if (badge) {
                const capsule = capsuleCache?.capsule ?? badge.querySelector('.ag-capsule');
                if (capsule && capsule.getAttribute('data-theme') !== mode)
                    capsule.setAttribute('data-theme', mode);
            }
            if (iconHydrator.getTheme() !== sampled.mode) {
                iconHydrator.setTheme(sampled.mode);
                if (popover)
                    void iconHydrator.hydrate(popover);
                if (analyticsPopover)
                    void iconHydrator.hydrate(analyticsPopover);
            }
        }
        catch {
            /* theme sampling is best-effort (sandboxed/renderer quirks) */
        }
        return mode;
    };
    const scheduleThemeRefresh = () => {
        if (stopped)
            return;
        if (themeTimer)
            clearTimeout(themeTimer);
        themeTimer = setTimeout(() => {
            themeTimer = undefined;
            if (stopped || !badge)
                return;
            applyTheme();
        }, 250);
    };
    const composerAncestorSignature = (composer) => {
        let sig = '';
        let node = composer;
        for (let depth = 0; node && depth < 12 && node !== doc.body; depth++) {
            sig += `${node.tagName}.${node.getAttribute('class') || ''}|${node.getAttribute('style') || ''};`;
            node = node.parentElement;
        }
        return sig;
    };
    const composerLayer = (composer) => {
        const signature = composerAncestorSignature(composer);
        if (composerLayerCache &&
            composerLayerCache.el === composer &&
            composerLayerCache.signature === signature) {
            return composerLayerCache.layer;
        }
        let z = 0;
        let node = composer;
        for (let depth = 0; node && depth < 12 && node !== doc.body; depth++) {
            const value = parseInt(getComputedStyleFn(node).zIndex || '0', 10);
            if (Number.isFinite(value))
                z = Math.max(z, value);
            node = node.parentElement;
        }
        composerLayerCache = { el: composer, signature, layer: z };
        return z;
    };
    const hudClamp = (value, min, max) => Math.max(min, Math.min(max, value));
    const hudViewportMetrics = () => {
        const vw = Math.max(0, Math.round(win.innerWidth || 0));
        const vh = Math.max(0, Math.round(win.innerHeight || 0));
        const scale = hudClamp(Math.min(vw, vh) / 1080, 0.75, 1.5);
        const margin = Math.round(hudClamp(12 * scale, 8, 24));
        const gap = Math.round(hudClamp(6 * scale, 4, 12));
        const popoverGap = Math.round(hudClamp(10 * scale, 6, 18));
        return { vw, vh, scale, margin, gap, popoverGap };
    };
    const setBadgePlacement = (placement) => {
        if (!badge)
            return;
        if (badge.getAttribute('data-agy-anchor') !== placement) {
            badge.setAttribute('data-agy-anchor', placement);
        }
    };
    const positionBadge = () => {
        positionBadgeCalls++;
        if (!badge)
            return 'right';
        const { vw, vh, scale, margin, gap } = hudViewportMetrics();
        const composer = getComposer(nowFn());
        if (composer) {
            if (badge.classList.contains('agy-ds-wait'))
                badge.classList.remove('agy-ds-wait');
            const w = Math.max(0, badge.offsetWidth || Math.round(120 * scale));
            const h = Math.max(0, badge.offsetHeight || Math.round(26 * scale));
            const rect = composer.getBoundingClientRect();
            // Guard against transient 0x0 / collapsed rects while fast thinking streams DOM updates.
            if (rect.width < 100 || rect.height < 16) {
                return badge.style.left ? 'left' : 'right';
            }
            const maxRight = Math.max(margin, vw - w - margin);
            const right = hudClamp(vw - rect.right + (3.75 + 1 / 3) * h, margin, maxRight);
            const maxTop = Math.max(margin, vh - h - margin);
            const desiredTop = rect.bottom + gap - h / 6;
            const aboveTop = rect.top - gap - h;
            let top = desiredTop;
            if (desiredTop + h > vh - margin && aboveTop >= margin)
                top = aboveTop;
            top = hudClamp(top, margin, maxTop);
            const layer = Math.max(1, composerLayer(composer) + 1);
            if (badge.style.zIndex !== String(layer))
                badge.style.zIndex = String(layer);
            if (popover && popover.style.zIndex !== String(layer + 1)) {
                popover.style.zIndex = String(layer + 1);
            }
            if (analyticsPopover) {
                const popoverZ = popover ? parseInt(popover.style.zIndex || '', 10) || 0 : 0;
                const nextZ = String(Math.max(analyticsPopover_1.HUD_ANALYTICS_Z_INDEX, layer + 2, popoverZ + 1));
                if (analyticsPopover.style.zIndex !== nextZ)
                    analyticsPopover.style.zIndex = nextZ;
            }
            if (badge.style.left !== 'auto')
                badge.style.left = 'auto';
            if (badge.style.bottom !== 'auto')
                badge.style.bottom = 'auto';
            if (badge.style.right !== `${right}px`)
                badge.style.right = `${right}px`;
            if (badge.style.top !== `${top}px`)
                badge.style.top = `${top}px`;
            setBadgePlacement('right');
            return 'right';
        }
        if (firstSeen && nowFn() - firstSeen > 6000 && badge.classList.contains('agy-ds-wait')) {
            badge.classList.remove('agy-ds-wait');
        }
        if (badge.style.left !== '')
            badge.style.left = '';
        if (badge.style.bottom !== '')
            badge.style.bottom = '';
        if (badge.style.right !== 'auto')
            badge.style.right = 'auto';
        if (badge.style.top !== 'auto')
            badge.style.top = 'auto';
        setBadgePlacement('left');
        if (analyticsPopover) {
            const badgeZ = parseInt(badge.style.zIndex || '', 10) || 0;
            const popoverZ = popover ? parseInt(popover.style.zIndex || '', 10) || 0 : 0;
            const nextZ = String(Math.max(analyticsPopover_1.HUD_ANALYTICS_Z_INDEX, badgeZ + 1, popoverZ + 1));
            if (analyticsPopover.style.zIndex !== nextZ)
                analyticsPopover.style.zIndex = nextZ;
        }
        return 'left';
    };
    const positionPopover = () => {
        if (!popover || !badge)
            return;
        const placement = positionBadge();
        const rect = badge.getBoundingClientRect();
        const { vw, vh, scale, margin, popoverGap } = hudViewportMetrics();
        const width = Math.min(popover.offsetWidth || Math.round(482 * scale), Math.max(0, vw - margin * 2));
        const height = Math.min(popover.offsetHeight || Math.round(500 * scale), Math.max(0, vh - margin * 2));
        if (placement === 'right') {
            const maxRight = Math.max(margin, vw - width - margin);
            const right = hudClamp(vw - rect.right, margin, maxRight);
            if (popover.style.left !== 'auto')
                popover.style.left = 'auto';
            const rightPx = `${right}px`;
            if (popover.style.right !== rightPx)
                popover.style.right = rightPx;
        }
        else {
            const maxLeft = Math.max(margin, vw - width - margin);
            const left = hudClamp(rect.left, margin, maxLeft);
            if (popover.style.right !== 'auto')
                popover.style.right = 'auto';
            const leftPx = `${left}px`;
            if (popover.style.left !== leftPx)
                popover.style.left = leftPx;
        }
        const aboveTop = rect.top - popoverGap - height;
        if (aboveTop >= margin) {
            const bottom = Math.max(margin, Math.min(vh - rect.top + popoverGap, vh - margin));
            if (popover.style.top !== 'auto')
                popover.style.top = 'auto';
            const bottomPx = `${bottom}px`;
            if (popover.style.bottom !== bottomPx)
                popover.style.bottom = bottomPx;
        }
        else {
            const belowTop = rect.bottom + popoverGap;
            const maxTop = Math.max(margin, vh - height - margin);
            const top = hudClamp(belowTop, margin, maxTop);
            if (popover.style.bottom !== 'auto')
                popover.style.bottom = 'auto';
            const topPx = `${top}px`;
            if (popover.style.top !== topPx)
                popover.style.top = topPx;
        }
        if (statsExpanded) {
            (0, analyticsPopover_1.positionAnalyticsPopover)(analyticsPopover, popover, vw, vh);
        }
    };
    /* ------------------------------ rendering ----------------------------- */
    const setAttrIfChanged = (el, name, value) => {
        if (el.getAttribute(name) !== value) {
            el.setAttribute(name, value);
            leafWrites++;
        }
    };
    const SNAPSHOT_STATS_FRESH_MS = 6000;
    const hashString = (input) => {
        let hash = 2166136261;
        for (let i = 0; i < input.length; i++) {
            hash ^= input.charCodeAt(i);
            hash = Math.imul(hash, 16777619);
        }
        return `${(hash >>> 0).toString(36)}:${input.length}`;
    };
    // Streaming FNV digest for legacy revision-less snapshots. It never allocates
    // a full JSON string (and never calls JSON.stringify on the snapshot).
    const hashUnknown = (value) => {
        let hash = 2166136261;
        let count = 0;
        const feed = (text) => {
            count += text.length;
            for (let i = 0; i < text.length; i++) {
                hash ^= text.charCodeAt(i);
                hash = Math.imul(hash, 16777619);
            }
        };
        const walk = (val, depth) => {
            if (depth > 20)
                return;
            if (val === null || val === undefined) {
                feed('n');
                return;
            }
            const kind = typeof val;
            if (kind === 'string') {
                const s = val;
                feed(`s${s.length}:${s}`);
                return;
            }
            if (kind === 'number' || kind === 'boolean' || kind === 'bigint') {
                feed(`${kind[0]}${String(val)}`);
                return;
            }
            if (kind === 'function' || kind === 'symbol')
                return;
            if (Array.isArray(val)) {
                feed(`[${val.length}`);
                for (const item of val)
                    walk(item, depth + 1);
                feed(']');
                return;
            }
            const obj = val;
            const keys = Object.keys(obj);
            feed(`{${keys.length}`);
            for (const key of keys) {
                feed(`k${key.length}:${key}`);
                walk(obj[key], depth + 1);
            }
            feed('}');
        };
        walk(value, 0);
        return `${(hash >>> 0).toString(36)}:${count}`;
    };
    const totalsSignature = (t) => t
        ? `${t.inputTokens ?? 0},${t.outputTokens ?? 0},${t.cacheHitTokens ?? 0},${t.cacheMissTokens ?? 0},${t.reasoningTokens ?? 0},${t.totalTokens ?? 0},${t.requests ?? 0}`
        : '-';
    const statsSignature = (stats) => {
        if (!stats)
            return 'null';
        const b = stats.balance;
        const lr = stats.lastRequest;
        return [
            stats.success ? 1 : 0,
            stats.configured ? 1 : 0,
            totalsSignature(stats.session),
            totalsSignature(stats.today),
            b
                ? `${b.isAvailable ? 1 : 0},${b.currency ?? ''},${b.totalBalance ?? ''},${b.grantedBalance ?? ''},${b.toppedUpBalance ?? ''},${b.fetchedAt ?? ''},${b.refreshing ? 1 : 0}`
                : '-',
            lr ? `${lr.model ?? ''},${lr.timestamp ?? ''},${lr.totalTokens ?? ''}` : '-',
            stats.sessionEffort ?? '',
            stats.orchestrator?.model ?? '',
            stats.orchestrator?.isDeepseek ? 1 : 0,
            stats.orchestratorEffort ?? '',
            stats.subagentEffort ?? '',
            stats.subagentModel ?? '',
        ].join('|');
    };
    const snapshotRevisionOf = (snap) => {
        const rev = snap?.revision;
        return typeof rev === 'number' && Number.isFinite(rev) ? rev : null;
    };
    const isRevisionedSnapshot = (snap) => snapshotRevisionOf(snap) !== null;
    const writeLeafText = (el, value) => {
        if (!el)
            return;
        if (el.textContent !== value) {
            el.textContent = value;
            leafWrites++;
        }
    };
    const writeLeafTextNode = (node, value) => {
        if (!node)
            return;
        if (node.nodeValue !== value) {
            node.nodeValue = value;
            leafWrites++;
        }
    };
    const writeLeafAttr = (el, name, value) => {
        if (!el)
            return;
        if (el.getAttribute(name) !== value) {
            el.setAttribute(name, value);
            leafWrites++;
        }
    };
    const removeLeafAttr = (el, name) => {
        if (!el)
            return;
        if (el.hasAttribute(name)) {
            el.removeAttribute(name);
            leafWrites++;
        }
    };
    const writeLeafClassFlag = (el, token, enabled) => {
        if (!el)
            return;
        if (el.classList.contains(token) !== enabled) {
            el.classList.toggle(token, enabled);
            leafWrites++;
        }
    };
    const writeLeafClassExact = (el, next) => {
        if (!el)
            return;
        if (el.className !== next) {
            el.className = next;
            leafWrites++;
        }
    };
    const GROUP_HOVER_TIP_Z_INDEX = '2147483003';
    const ensureGroupHoverTip = () => {
        if (groupHoverTip && groupHoverTip.isConnected)
            return groupHoverTip;
        if (!doc.body)
            return null;
        groupHoverTip = doc.createElement('div');
        groupHoverTip.className = 'agy-hub-group-hover-tip';
        groupHoverTip.setAttribute('role', 'tooltip');
        groupHoverTip.style.zIndex = GROUP_HOVER_TIP_Z_INDEX;
        doc.body.appendChild(groupHoverTip);
        return groupHoverTip;
    };
    const hideGroupHoverTip = () => {
        groupHoverTipTarget = null;
        if (!groupHoverTip)
            return;
        groupHoverTip.classList.remove('agy-hub-group-hover-tip--visible');
        groupHoverTip.textContent = '';
    };
    const removeGroupHoverTip = () => {
        groupHoverTipTarget = null;
        if (!groupHoverTip)
            return;
        groupHoverTip.remove();
        groupHoverTip = null;
    };
    const positionGroupHoverTip = (tip, x, y) => {
        const vw = win.innerWidth || 0;
        const vh = win.innerHeight || 0;
        const rect = tip.getBoundingClientRect ? tip.getBoundingClientRect() : null;
        const tipW = (rect && rect.width) || tip.offsetWidth || 0;
        const tipH = (rect && rect.height) || tip.offsetHeight || 0;
        const pad = 8;
        let left = x + 12;
        let top = y + 14;
        if (vw > 0 && tipW > 0 && left + tipW > vw - pad)
            left = vw - tipW - pad;
        if (vh > 0 && tipH > 0 && top + tipH > vh - pad)
            top = y - tipH - 8;
        if (left < pad)
            left = pad;
        if (top < pad)
            top = pad;
        tip.style.left = `${Math.round(left)}px`;
        tip.style.top = `${Math.round(top)}px`;
    };
    const showGroupHoverTip = (tile, event) => {
        const label = (tile.getAttribute('data-agy-group-full-label') || '').trim();
        if (!label) {
            hideGroupHoverTip();
            return;
        }
        const tip = ensureGroupHoverTip();
        if (!tip)
            return;
        if (groupHoverTipTarget !== tile) {
            groupHoverTipTarget = tile;
            tip.textContent = label;
        }
        tip.classList.add('agy-hub-group-hover-tip--visible');
        const pointer = event;
        const tileRect = tile.getBoundingClientRect ? tile.getBoundingClientRect() : null;
        const hasClientPoint = typeof pointer.clientX === 'number' &&
            typeof pointer.clientY === 'number' &&
            (pointer.clientX !== 0 || pointer.clientY !== 0);
        const x = hasClientPoint ? pointer.clientX : tileRect ? tileRect.left : 0;
        const y = hasClientPoint ? pointer.clientY : tileRect ? tileRect.bottom : 0;
        positionGroupHoverTip(tip, x, y);
    };
    const findGroupHoverTile = (event) => {
        const raw = event.target;
        if (!raw || typeof raw.closest !== 'function')
            return null;
        return raw.closest('.agy-hub-group-tile[data-agy-group-full-label]');
    };
    const invalidateSnapshotDerivedCaches = () => {
        visualCacheDirty = true;
        cooldownSigDirty = true;
        visualCacheValidUntil = Number.POSITIVE_INFINITY;
        cooldownSigValidUntil = Number.POSITIVE_INFINITY;
    };
    const hasPushedVisualState = (snap) => {
        if (!snap)
            return false;
        const raw = snap.visualState ??
            snap.state?.visualState;
        return Boolean(raw && typeof raw === 'object' && (0, types_1.isCapsuleVisualPhase)(raw.phase));
    };
    const computeVisualBoundary = (snap, now) => {
        if (hasPushedVisualState(snap)) {
            const raw = snap.visualState ??
                snap.state?.visualState;
            if (raw && raw.phase !== 'settled')
                return Number.POSITIVE_INFINITY;
            const live = (snap.activeSubagents ?? []).some((a) => a.status === 'running' || a.status === 'waiting') ||
                (snap.state?.tasks ?? []).some((t) => t.status === 'running');
            if (!live && Number(snap.errorAgentCount ?? 0) <= 0)
                return Number.POSITIVE_INFINITY;
        }
        let boundary = Number.POSITIVE_INFINITY;
        const cooldowns = snap.state?.cooldowns ?? {};
        for (const id in cooldowns) {
            if (!Object.prototype.hasOwnProperty.call(cooldowns, id))
                continue;
            const until = Date.parse(cooldowns[id]?.until ?? '');
            if (Number.isFinite(until) && until > now && until < boundary)
                boundary = until;
        }
        for (const activity of snap.activeSubagents ?? []) {
            if (!activity)
                continue;
            const anomaly = activity.anomaly;
            if (anomaly && activity.status !== 'completed' && activity.status !== 'aborted') {
                if (typeof anomaly.displayUntil === 'number' &&
                    anomaly.displayUntil > now &&
                    anomaly.displayUntil < boundary) {
                    boundary = anomaly.displayUntil;
                }
                if (anomaly.severity === 'hanging' &&
                    typeof anomaly.flashUntil === 'number' &&
                    anomaly.flashUntil > now &&
                    anomaly.flashUntil < boundary) {
                    boundary = anomaly.flashUntil;
                }
            }
            if (activity.status === 'completed' && typeof activity.endedAt === 'number' && activity.endedAt > 0) {
                const end = activity.endedAt;
                if (now < end && end < boundary)
                    boundary = end;
                else if (now >= end &&
                    end - activity.startedAt >= types_1.SETTLED_MIN_RUN_MS &&
                    now < end + types_1.SETTLED_DURATION_MS &&
                    end + types_1.SETTLED_DURATION_MS < boundary) {
                    boundary = end + types_1.SETTLED_DURATION_MS;
                }
            }
        }
        for (const task of snap.state?.tasks ?? []) {
            if (!task || task.status !== 'completed' || !task.endedAt)
                continue;
            const startMs = Date.parse(task.startedAt);
            const endMs = Date.parse(task.endedAt);
            if (!Number.isFinite(startMs) || !Number.isFinite(endMs))
                continue;
            if (now < endMs && endMs < boundary)
                boundary = endMs;
            else if (now >= endMs &&
                endMs - startMs >= types_1.SETTLED_MIN_RUN_MS &&
                now < endMs + types_1.SETTLED_DURATION_MS &&
                endMs + types_1.SETTLED_DURATION_MS < boundary) {
                boundary = endMs + types_1.SETTLED_DURATION_MS;
            }
        }
        return boundary;
    };
    const getResolvedVisualState = (now) => {
        const snap = snapshot;
        if (!snap)
            return null;
        if (!visualCacheDirty && visualCache && now < visualCacheValidUntil)
            return visualCache;
        let resolved;
        try {
            resolved = (0, types_1.resolveVisualState)(snap, now);
        }
        catch {
            resolved = {
                phase: 'idle',
                activeCount: 0,
                anomalyLevel: 0,
                anomalyCount: 0,
                routingLocked: false,
                hasPendingTodo: false,
            };
        }
        visualCache = resolved;
        visualCacheDirty = false;
        visualCacheValidUntil = computeVisualBoundary(snap, now);
        return resolved;
    };
    const recomputeCooldownSignature = (now) => {
        const snap = snapshot;
        if (!snap) {
            cooldownSigCache = '';
            cooldownSigValidUntil = Number.POSITIVE_INFINITY;
            cooldownSigDirty = false;
            return '';
        }
        const ids = [];
        let boundary = Number.POSITIVE_INFINITY;
        const cooldowns = snap.state?.cooldowns ?? {};
        for (const id in cooldowns) {
            if (!Object.prototype.hasOwnProperty.call(cooldowns, id))
                continue;
            const entry = cooldowns[id];
            const until = entry && typeof entry.until === 'string' ? Date.parse(entry.until) : NaN;
            if (Number.isFinite(until) && until > now) {
                if (!ids.includes(id))
                    ids.push(id);
                if (until < boundary)
                    boundary = until;
            }
        }
        const quotas = snap.state?.quotas;
        if (quotas) {
            for (const id in quotas) {
                if (!Object.prototype.hasOwnProperty.call(quotas, id))
                    continue;
                const quota = quotas[id];
                const raw = quota && typeof quota.cooldownUntil === 'string' ? quota.cooldownUntil : '';
                const until = raw ? Date.parse(raw) : NaN;
                if (Number.isFinite(until) && until > now) {
                    if (!ids.includes(id))
                        ids.push(id);
                    if (until < boundary)
                        boundary = until;
                }
            }
        }
        ids.sort();
        cooldownSigCache = ids.join(',');
        cooldownSigValidUntil = boundary;
        cooldownSigDirty = false;
        return cooldownSigCache;
    };
    const getActiveCooldownSignature = (now) => {
        if (!cooldownSigDirty && now < cooldownSigValidUntil)
            return cooldownSigCache;
        return recomputeCooldownSignature(now);
    };
    const hasActiveCooldown = (now) => getActiveCooldownSignature(now).length > 0;
    const updateLiveMotionState = (now) => {
        if (!liveMotion)
            return;
        const snap = snapshot;
        if (!snap) {
            liveMotion.setState({ phase: 'idle', activeCount: 0, tokensPerSec: 0, activity: 0 });
            return;
        }
        const visual = getResolvedVisualState(now);
        if (!visual) {
            liveMotion.setState({ phase: 'idle', activeCount: 0, tokensPerSec: 0, activity: 0 });
            return;
        }
        let liveSum = 0;
        for (const activity of snap.activeSubagents ?? []) {
            if (!activity)
                continue;
            if (activity.status !== 'running' && activity.status !== 'waiting')
                continue;
            if (typeof activity.tokensPerSec === 'number' &&
                Number.isFinite(activity.tokensPerSec) &&
                activity.tokensPerSec > 0) {
                liveSum += activity.tokensPerSec;
            }
        }
        let tokensPerSec = liveSum;
        if (tokensPerSec <= 0 &&
            typeof snap.tokensPerSec === 'number' &&
            Number.isFinite(snap.tokensPerSec) &&
            snap.tokensPerSec > 0) {
            tokensPerSec = snap.tokensPerSec;
        }
        liveMotion.setState({
            visualState: visual,
            phase: visual.phase,
            activeCount: visual.activeCount,
            anomalyLevel: visual.anomalyLevel,
            anomalyCount: visual.anomalyCount,
            routingLocked: visual.routingLocked,
            hasPendingTodo: visual.hasPendingTodo,
            tokensPerSec,
            activity: visual.activeCount > 0 ? Math.min(1, visual.activeCount) : 0,
        });
    };
    const attachLiveMotionRoots = () => {
        if (!liveMotion || !badge)
            return;
        try {
            // While the popover is closed only the badge needs animation; attaching
            // closed popover layers would rewrite their inline styles on every
            // background refresh and violate the untouched-closed-popover contract.
            const isOpen = Boolean(popover?.classList.contains('agy-ds-pop-open'));
            if (isOpen) {
                const dock = cachedDock || popover?.querySelector('.agy-hub-dock') || null;
                const keystone = cachedKeystone || dock?.querySelector('button.agy-hub-keystone') || null;
                liveMotion.attach({ badge, popover, dock, keystone });
            }
            else {
                liveMotion.attach({ badge });
                // Keep the hidden-panel roots marked as driver-owned (paused) without
                // attaching their effect layers, so closed background ticks cannot
                // rewrite inline styles inside the closed popover DOM.
                const dock = cachedDock || popover?.querySelector('.agy-hub-dock') || null;
                const keystone = cachedKeystone || dock?.querySelector('button.agy-hub-keystone') || null;
                if (popover && popover.getAttribute('data-live-motion') !== 'paused') {
                    popover.setAttribute('data-live-motion', 'paused');
                }
                if (dock && dock.getAttribute('data-live-motion') !== 'paused') {
                    dock.setAttribute('data-live-motion', 'paused');
                }
                if (keystone && keystone.getAttribute('data-live-motion') !== 'paused') {
                    keystone.setAttribute('data-live-motion', 'paused');
                }
            }
        }
        catch {
            /* best-effort */
        }
        liveMotionAttachDirty = false;
    };
    const clearCapsuleCache = () => {
        capsuleCache = null;
    };
    const clearPopoverLeafCaches = () => {
        cachedDock = null;
        cachedKeystone = null;
        cachedKeystoneDots = null;
        cachedKeystonePill = null;
        cachedDockButtons = [];
        cachedHeaderPill = null;
        cachedOverviewHeadRate = null;
        cachedProviderName = null;
        cachedProviderHeadRate = null;
        cachedProviderHeadDot = null;
        cachedHeroValue = null;
        cachedHeroLabel = null;
        cachedMetricsCards = {};
        cachedProviderRows = [];
        cachedTaskRows = [];
    };
    const snapshotHasLiveActivity = (now) => {
        const snap = snapshot;
        if (!snap)
            return false;
        for (const activity of snap.activeSubagents ?? []) {
            if (activity.status === 'running' || activity.status === 'waiting')
                return true;
        }
        for (const task of snap.state?.tasks ?? []) {
            if (task.status === 'running' || task.status === 'queued')
                return true;
        }
        const vs = snap.visualState ??
            snap.state?.visualState;
        if (vs && typeof vs === 'object') {
            const activeCount = Number(vs.activeCount);
            if (Number.isFinite(activeCount) && activeCount > 0)
                return true;
            if (vs.phase === 'running' ||
                vs.phase === 'parallel' ||
                vs.phase === 'waiting' ||
                vs.phase === 'degraded' ||
                vs.phase === 'anomaly_low' ||
                vs.phase === 'anomaly_high') {
                return true;
            }
        }
        return hasActiveCooldown(now);
    };
    const snapshotHasFreshDeepseekStats = () => {
        if (!snapshot || !statsFreshFromSnapshotAt)
            return false;
        if (nowFn() - statsFreshFromSnapshotAt >= SNAPSHOT_STATS_FRESH_MS)
            return false;
        const ds = snapshot.deepseekStats;
        return Boolean(ds && typeof ds === 'object' && ds.session && ds.today);
    };
    const FREE_AUTH_ACTIVE_PHASES = new Set([
        'awaiting_user',
        'exchanging',
        'verifying',
    ]);
    const currentFreeAuthSession = () => {
        const session = snapshot?.freeAuthSession ?? null;
        if (!session) {
            freeAuthDismissedSessionId = null;
            return null;
        }
        if (freeAuthDismissedSessionId && freeAuthDismissedSessionId !== session.sessionId) {
            freeAuthDismissedSessionId = null;
        }
        if (freeAuthDismissedSessionId === session.sessionId)
            return null;
        return session;
    };
    const clearFreeAuthCountdown = () => {
        if (freeAuthCountdownTimer !== undefined) {
            clearInterval(freeAuthCountdownTimer);
            freeAuthCountdownTimer = undefined;
        }
    };
    const syncFreeAuthCountdown = () => {
        const session = currentFreeAuthSession();
        const popoverOpen = Boolean(popover && popover.classList.contains('agy-ds-pop-open'));
        const needed = Boolean(!stopped &&
            !doc.hidden &&
            windowFocused &&
            popover &&
            popoverOpen &&
            popoverRenderedOnce &&
            session &&
            FREE_AUTH_ACTIVE_PHASES.has(session.phase));
        if (!needed) {
            clearFreeAuthCountdown();
            return;
        }
        if (freeAuthCountdownTimer !== undefined)
            return;
        freeAuthCountdownTimer = setInterval(() => {
            if (stopped ||
                doc.hidden ||
                !windowFocused ||
                !popover ||
                !popover.classList.contains('agy-ds-pop-open')) {
                syncFreeAuthCountdown();
                return;
            }
            const current = currentFreeAuthSession();
            if (!current || !FREE_AUTH_ACTIVE_PHASES.has(current.phase)) {
                syncFreeAuthCountdown();
                return;
            }
            const remaining = Math.max(0, Math.ceil((current.expiresAt - nowFn()) / 1000));
            const nextText = `${remaining}s`;
            const countdowns = popover.querySelectorAll('[data-agy-free-auth-countdown="true"]');
            countdowns.forEach((el) => {
                if (el.textContent !== nextText)
                    el.textContent = nextText;
            });
        }, 1000);
    };
    const maybeAutoOpenFreeAuth = () => {
        const session = snapshot?.freeAuthSession;
        if (!session || session.promptUser !== true)
            return false;
        if (session.phase === 'enrolled' ||
            session.phase === 'cancelled' ||
            session.phase === 'timed_out') {
            return false;
        }
        if (freeAuthDismissedSessionId === session.sessionId)
            return false;
        const key = `${session.sessionId}:${session.phase}`;
        if (key === freeAuthAutoOpenKey)
            return false;
        freeAuthAutoOpenKey = key;
        if (popover && !popover.classList.contains('agy-ds-pop-open')) {
            popoverDirty = true;
            openPopoverImpl?.();
            return true;
        }
        if (popover) {
            popoverDirty = true;
            return false;
        }
        return false;
    };
    const buildRenderKey = (now) => {
        const snap = snapshot;
        const statsKey = hashString(statsSignature(latestStats));
        const revision = snapshotRevisionOf(snap);
        currentFreeAuthSession();
        if (revision !== null) {
            // v28: push-driven revision key — no per-tick full snapshot digest and no
            // timeBucket; time-dependent text is patched by the lightweight 1s tick.
            return `rev:${revision}|fa:${hashUnknown(snap?.freeAuthSession ?? null)}|fad:${freeAuthDismissedSessionId ?? ''}|stats:${statsKey}`;
        }
        // Compatibility fallback for revision-less (legacy) snapshots: digest key
        // fields only, and include timeBucket only when real live/countdown UI exists
        // (completed tasks are ignored).
        const timeSensitive = snapshotHasLiveActivity(now);
        const timeBucket = timeSensitive ? Math.floor(now / 1000) : 0;
        const digest = snap ? hashUnknown(snap) : 'null';
        return `${digest}|${statsKey}|${timeBucket}`;
    };
    const capsuleLabelStructureSig = (leaves) => `${leaves.quotaText ? 1 : 0}`;
    const readCapsuleCache = (capsule, label, lanes, badgeEl) => {
        const slot = label.querySelector('.agy-hub-slot');
        const nameEl = slot?.querySelector('.agy-hub-name');
        if (!slot || !nameEl)
            return null;
        const liveEl = label.querySelector('.agy-hub-live');
        let anomalyEl = null;
        let liveTextNode = null;
        if (liveEl) {
            anomalyEl = liveEl.querySelector('.agy-hub-anomaly-label');
            for (let i = 0; i < liveEl.childNodes.length; i++) {
                const node = liveEl.childNodes[i];
                if (node.nodeType === 3) {
                    liveTextNode = node;
                    break;
                }
            }
        }
        return {
            capsule,
            label,
            lanes,
            badge: badgeEl,
            slot,
            nameEl,
            modelEl: slot.querySelector('.agy-hub-model'),
            quotaEl: slot.querySelector('.agy-hub-quota'),
            liveEl,
            anomalyEl,
            liveTextNode,
            parallelEl: label.querySelector('.agy-hub-parallel'),
            flashEl: label.querySelector('.agy-hub-flash'),
            rateEl: label.querySelector('.agy-hub-rate'),
            todayEl: label.querySelector('.agy-hub-today'),
            labelSig: '',
        };
    };
    const buildCapsuleCacheFromBadge = () => {
        if (!badge)
            return null;
        const capsule = badge.querySelector('.ag-capsule');
        const label = capsule?.querySelector('.ag-cap-label');
        const lanes = capsule?.querySelector('.ag-cap-lanes');
        const badgeEl = capsule?.querySelector('.ag-cap-badge');
        if (!capsule || !label || !lanes || !badgeEl)
            return null;
        return readCapsuleCache(capsule, label, lanes, badgeEl);
    };
    const patchCapsuleLabelLeaves = (cache, leaves) => {
        writeLeafAttr(cache.slot, 'data-agy-hub-slot', leaves.providerId);
        writeLeafText(cache.nameEl, leaves.providerLabel);
        if (cache.quotaEl)
            writeLeafText(cache.quotaEl, leaves.quotaText);
        if (cache.rateEl)
            writeLeafText(cache.rateEl, leaves.rateText);
        if (cache.todayEl)
            writeLeafText(cache.todayEl, `\u00b7 Day ${leaves.todayText}`);
    };
    const renderBadge = () => {
        renderBadgeCalls++;
        syncBadgeDom(nowFn());
    };
    const syncBadgeDom = (now) => {
        if (!badge)
            return;
        activeCooldownKeyLast = getActiveCooldownSignature(now);
        const mode = currentTheme;
        let visualPhase;
        try {
            const capsuleState = {
                stats: latestStats,
                snapshot,
                flash: flashEvent,
                now,
                theme: mode,
                visualState: getResolvedVisualState(now) ?? undefined,
            };
            if (snapshot) {
                const model = (0, capsuleView_1.buildCapsuleModel)(capsuleState);
                visualPhase = model?.phase ?? capsuleState.visualState?.phase;
                let existing = capsuleCache;
                if (existing && (!existing.capsule.isConnected || existing.capsule.parentElement !== badge)) {
                    existing = null;
                    capsuleCache = null;
                }
                if (model && existing) {
                    const capsule = existing.capsule;
                    const prevState = capsule.getAttribute('data-state');
                    const prevSettled = capsule.getAttribute('data-settled-seq');
                    const nextSettled = typeof model.settledSeq === 'number' ? String(model.settledSeq) : null;
                    setAttrIfChanged(capsule, 'data-theme', model.theme);
                    const stateChanged = prevState !== model.phase;
                    const settledChanged = prevSettled !== nextSettled;
                    if (stateChanged) {
                        capsule.setAttribute('data-state', model.phase);
                        leafWrites++;
                    }
                    else if (model.phase === 'settled' && settledChanged) {
                        capsule.removeAttribute('data-state');
                        void capsule.offsetWidth;
                        capsule.setAttribute('data-state', model.phase);
                        leafWrites += 2;
                    }
                    setAttrIfChanged(capsule, 'data-concurrency', String(model.concurrency));
                    setAttrIfChanged(capsule, 'data-lock', model.locked ? 'true' : 'false');
                    setAttrIfChanged(capsule, 'data-todo', model.todo ? 'true' : 'false');
                    if (nextSettled !== null)
                        writeLeafAttr(capsule, 'data-settled-seq', nextSettled);
                    else
                        removeLeafAttr(capsule, 'data-settled-seq');
                    writeLeafClassFlag(capsule, 'agy-hub-alert-red', model.alert);
                    const sig = capsuleLabelStructureSig(model.leaves);
                    if (sig !== existing.labelSig) {
                        existing.label.innerHTML = model.labelHtml;
                        const rebuilt = readCapsuleCache(existing.capsule, existing.label, existing.lanes, existing.badge);
                        if (rebuilt) {
                            rebuilt.labelSig = sig;
                            capsuleCache = rebuilt;
                            existing = rebuilt;
                        }
                    }
                    else {
                        patchCapsuleLabelLeaves(existing, model.leaves);
                    }
                    lastCapsuleLabelHtml = model.labelHtml;
                    if (existing.lanes.childElementCount !== model.laneCount) {
                        while (existing.lanes.childElementCount > model.laneCount) {
                            existing.lanes.lastElementChild?.remove();
                            leafWrites++;
                        }
                        while (existing.lanes.childElementCount < model.laneCount) {
                            existing.lanes.appendChild(doc.createElement('i'));
                            leafWrites++;
                        }
                    }
                    writeLeafClassExact(existing.badge, model.badgeClass);
                    if (model.badgeAriaLabel)
                        writeLeafAttr(existing.badge, 'aria-label', model.badgeAriaLabel);
                    else
                        removeLeafAttr(existing.badge, 'aria-label');
                    writeLeafText(existing.badge, model.badgeText);
                }
                else if (model) {
                    badge.innerHTML = model.html;
                    lastCapsuleLabelHtml = model.labelHtml;
                    const cache = buildCapsuleCacheFromBadge();
                    if (cache) {
                        cache.labelSig = capsuleLabelStructureSig(model.leaves);
                        capsuleCache = cache;
                    }
                    else {
                        capsuleCache = null;
                    }
                    liveMotionAttachDirty = true;
                }
                else {
                    badge.innerHTML = latestStats ? (0, capsuleView_1.legacyCapsuleHtml)(latestStats) : '';
                    lastCapsuleLabelHtml = null;
                    clearCapsuleCache();
                    liveMotionAttachDirty = true;
                }
            }
            else {
                badge.innerHTML = latestStats ? (0, capsuleView_1.legacyCapsuleHtml)(latestStats) : '';
                lastCapsuleLabelHtml = null;
                clearCapsuleCache();
                liveMotionAttachDirty = true;
            }
        }
        catch {
            badge.innerHTML = latestStats ? (0, capsuleView_1.legacyCapsuleHtml)(latestStats) : '';
            lastCapsuleLabelHtml = null;
            clearCapsuleCache();
            liveMotionAttachDirty = true;
        }
        const low = (latestStats?.balance?.isAvailable ?? false) &&
            parseFloat(latestStats?.balance?.totalBalance ?? '') < 10;
        const v32 = !!snapshot;
        writeLeafClassFlag(badge, 'agy-ds-v32', v32);
        writeLeafClassFlag(badge, 'agy-ds-low', !snapshot && !!low);
        writeLeafClassFlag(badge, 'agy-hub-flashing', (0, capsuleView_1.isFlashActive)(flashEvent, now));
        writeLeafClassFlag(badge, 'agy-hub-alert-red', false);
        if (visualPhase)
            writeLeafAttr(badge, 'data-visual-state', visualPhase);
        else
            removeLeafAttr(badge, 'data-visual-state');
        updateLiveMotionState(now);
        if (liveMotionAttachDirty && popoverRenderedOnce)
            attachLiveMotionRoots();
        if (snapshot && badge) {
            const capEl = capsuleCache?.capsule ?? badge.querySelector('.ag-capsule');
            if (capEl) {
                if (!capsuleLiveDriver) {
                    capsuleLiveDriver = (0, capsuleLiveDriver_1.createCapsuleLiveDriver)({
                        now: nowFn,
                        onDeadline: () => {
                            if (!stopped && !doc.hidden && windowFocused) {
                                modernUiTick(nowFn());
                            }
                        },
                    });
                }
                capsuleLiveDriver.attach({
                    capsule: capEl,
                    rateEl: capEl.querySelector('.agy-hub-rate'),
                    todayEl: capEl.querySelector('.agy-hub-today'),
                    costEl: capEl.querySelector('.agy-hub-cost'),
                });
                capsuleLiveDriver.setPaused(Boolean(doc.hidden) || !windowFocused);
                const frame = (0, capsuleLiveDriver_1.buildHudCapsuleFrame)(snapshot, ++capsuleFrameRev, now, latestStats?.today?.totalTokens ?? 0);
                capsuleLiveDriver.applyFrame(frame);
            }
        }
    };
    const patchMountedPanel = (existingPanel, freshPanel, freshPanelHtml, resetUnfocusedInputs) => {
        if (freshPanelHtml === lastPanelHtml && !resetUnfocusedInputs)
            return false;
        const prevBody = existingPanel.querySelector('.agy-hub-panel-body');
        const prevScrollTop = prevBody ? prevBody.scrollTop : 0;
        const active = doc.activeElement;
        const focusInside = active && active !== doc.body && existingPanel.contains(active) ? active : null;
        const focusKey = focusInside ? elementMatchKey(focusInside) : '';
        let savedValue;
        let savedSelStart = null;
        let savedSelEnd = null;
        if (focusInside && (focusInside.tagName === 'INPUT' || focusInside.tagName === 'TEXTAREA')) {
            const field = focusInside;
            savedValue = field.value;
            try {
                savedSelStart = field.selectionStart;
                savedSelEnd = field.selectionEnd;
            }
            catch {
                savedSelStart = null;
                savedSelEnd = null;
            }
        }
        morphChildren(existingPanel, freshPanel, focusInside, resetUnfocusedInputs);
        if (focusInside && !focusInside.isConnected && focusKey) {
            const replacement = Array.from(existingPanel.querySelectorAll('*')).find((el) => elementMatchKey(el) === focusKey);
            if (replacement) {
                if (savedValue !== undefined &&
                    (replacement.tagName === 'INPUT' || replacement.tagName === 'TEXTAREA')) {
                    try {
                        replacement.value = savedValue;
                    }
                    catch {
                        /* ignore */
                    }
                }
                try {
                    replacement.focus();
                    if (savedSelStart !== null &&
                        (replacement.tagName === 'INPUT' || replacement.tagName === 'TEXTAREA')) {
                        replacement.setSelectionRange(savedSelStart, savedSelEnd ?? savedSelStart);
                    }
                }
                catch {
                    /* ignore */
                }
            }
        }
        else if (focusInside && focusInside.isConnected && doc.activeElement !== focusInside) {
            try {
                focusInside.focus();
            }
            catch {
                /* ignore */
            }
        }
        const nextBody = existingPanel.querySelector('.agy-hub-panel-body');
        if (nextBody && nextBody.scrollTop !== prevScrollTop)
            nextBody.scrollTop = prevScrollTop;
        lastPanelHtml = freshPanelHtml;
        return true;
    };
    const computePopoverStructureSig = (now) => {
        const snap = snapshot;
        const stats = latestStats;
        const wb = snap?.state?.workbuddy;
        currentFreeAuthSession();
        let sig = `s:${snap ? 1 : 0}|sel:${selectedProviderId}|mr:${metricRange}|se:${statsExpanded ? 1 : 0}` +
            `|an:${analyticsRange},${analyticsMetric},${analyticsLoading ? 1 : 0}` +
            `|wb:${wbModelDropdownOpen ? 1 : 0},${wbEditingModelId ?? ''},${wbLoginModalOpen ? 1 : 0},${wbLoginStatus ?? ''},${wbLoginStatusKind ?? ''}` +
            `|wbs:${activeWorkbuddySourceId()},${hashUnknown(wbLoginStatusBySource)}` +
            `|ad:${addProviderOpen ? 1 : 0},${addProviderKind},${addProviderApiFormat},${addProviderFetching ? 1 : 0},${addProviderFetchError},${hashUnknown(addProviderDraft)},${hashUnknown(addProviderDiscoveredModels)},${hashUnknown(addProviderSelectedModels)}` +
            `|pf:${hashUnknown(providerFetchStatus)}|pp:${hashUnknown(providerPricingStatus)}|pe:${providerPriceEditOpen ? 1 : 0},${providerPriceEditModelId}` +
            `|cm:${hashUnknown(providerContextMenu)}|pm:${priorityModalOpen ? 1 : 0}` +
            `|ss:${activeSessionId ?? ''},${hudScopeMode}|sq:${providerSearchQuery}` +
            `|cc:${connectionCheckBusy ? 1 : 0},${hashUnknown(connectionCheckModal)}` +
            `|grp:${groupModalOpen ? 1 : 0},${groupModalQuery},${groupBatchStatus},${groupDraftName},${groupDispatchTasks},${groupSelectedIds.join(',')},${hashUnknown(groupProbeStatus)},${hashUnknown(snap?.state?.providerGroups)},${hashUnknown(snap?.providerGroupRuntime ?? null)}|fbs:${freeBatchStatus}` +
            `|pa:${providerAuthBusy ?? ''},${hashUnknown(providerAuthStatus)}` +
            `|sw:${swarmModalOpen ? 1 : 0},${(() => {
                const sid = activeSessionId || 'default';
                const sw = snap?.state
                    ?.sessionSettings?.[sid];
                const en = sw?.swarmEnabled === true ? 1 : 0;
                const ex = typeof sw?.swarmExclusiveWrite === 'boolean' ? (sw.swarmExclusiveWrite ? 1 : 0) : 1;
                const sp = sw?.swarmAllowWorkerSpawn === true ? 1 : 0;
                return `${en},${ex},${sp}`;
            })()},${hashUnknown(snap?.swarm ?? null)}` +
            `|fa:${hashUnknown(snap?.freeAuthSession ?? null)}|fad:${freeAuthDismissedSessionId ?? ''}` +
            `|lp:${hashUnknown(snap?.state?.lowPrivacyProviders)},${snap?.state?.lowPrivacyDisabledForSession ? 1 : 0},${hashUnknown(activeSessionId
                ? snap?.state
                    ?.sessionSettings?.[activeSessionId]?.lowPrivacyDisabled === true
                : false)},${lowPrivacyStatus}|tw:${traeWorkerBusy ? 1 : 0},${traeWorkerStatusText},${hashUnknown(snap?.traeWorker ?? null)}`;
        if (taskDetailState)
            sig += `|td:${hashUnknown(taskDetailState)}`;
        if (workbuddySnapshot)
            sig += `|wbv:${hashUnknown(workbuddySnapshot)}`;
        if (Object.keys(workbuddySnapshots).length > 0)
            sig += `|wbsnaps:${hashUnknown(workbuddySnapshots)}`;
        if (stats) {
            const b = stats.balance;
            sig +=
                `|st:${stats.success ? 1 : 0},${stats.configured ? 1 : 0},${stats.orchestrator?.isDeepseek ? 1 : 0},${stats.orchestrator?.model ?? ''},${stats.orchestratorEffort ?? ''},${stats.subagentEffort ?? ''},${stats.subagentModel ?? ''}` +
                    `,${b ? `${b.isAvailable ? 1 : 0},${b.currency ?? ''},${b.toppedUpBalance ?? ''},${b.grantedBalance ?? ''}` : '-'}`;
        }
        if (subagentConfig)
            sig += `|cfg:${hashUnknown({ models: subagentConfig.models, selected: subagentConfig.selected })}`;
        if (!snap)
            return sig;
        sig += `|cli:${snap.cliReady ? 1 : 0}`;
        const routing = snap.state?.routing;
        sig += `|rt:${routing?.allowAgentPickEngine ? 1 : 0},${routing?.lockedTarget ?? ''}`;
        const architecture = snap.state?.architecture;
        sig += `|arch:${architecture?.mode ?? ''},${architecture?.previousNonSoloMode ?? ''},${hashUnknown(architecture?.customRule)},${architecture?.strictRestrictions ? '1' : '0'}`;
        const agyOfficial = snap.state?.agyOfficial;
        sig += `|agyo:${hashUnknown(agyOfficial)}`;
        sig += `|web:${snap.state?.webAccess?.enabled !== false ? 1 : 0}`;
        sig += `|at:${hashUnknown(snap.state?.agentAutoTune)}`;
        sig += `|pa:${hashUnknown(snap.state?.providerAvailability)}`;
        if (snap.advisor?.pendingConfirmationItems?.length) {
            sig += `|advp:${hashUnknown(snap.advisor.pendingConfirmationItems)}`;
        }
        const sessionArchitecture = hudScopeMode !== 'global' && activeSessionId
            ? snap.state?.sessionSettings?.[activeSessionId]?.architecture
            : undefined;
        sig += `|archsess:${sessionArchitecture?.mode ?? architecture?.mode ?? ''},${hashUnknown(sessionArchitecture)}`;
        if (hudScopeMode !== 'global' && activeSessionId) {
            sig += `|auto:${hashUnknown(snap.state?.sessionSettings?.[activeSessionId]?.auto)}`;
        }
        sig += `|pr:${hashUnknown(snap.state?.peerReview)}`;
        if (snap.state?.providerSettings)
            sig += `|ps:${hashUnknown(snap.state.providerSettings)}`;
        if (wb) {
            sig += `|wbc:${wb.enabled ? 1 : 0},${wb.edition ?? ''},${wb.loggedIn ? 1 : 0},${wb.selectedModel ?? ''},${wb.allowAutoModelSwitch ? 1 : 0},${wb.autoSwitchScope ?? ''},${(wb.allowedAutoModels ?? []).join(',')},${wb.maxTurns ?? 0},${wb.creditFuseLimit ?? 0},${wb.quotaSource ?? ''}`;
        }
        if (snap.workbuddyActiveSource || snap.state?.workbuddyActiveSource) {
            sig += `|wbact:${snap.workbuddyActiveSource ?? ''}:${snap.state?.workbuddyActiveSource ?? ''}`;
        }
        if (snap.workbuddySources)
            sig += `|wbpub:${hashUnknown(snap.workbuddySources)}`;
        if (snap.state?.workbuddySources)
            sig += `|wbstate:${hashUnknown(snap.state.workbuddySources)}`;
        sig += '|prov:';
        for (const p of snap.providers ?? []) {
            const models = (p.models ?? []).map((m) => `${m.id}${m.is_free ? '*' : ''}`).join(',');
            sig += `${p.id}:${p.configured ? 1 : 0}:${p.driver ?? ''}:${p.category ?? ''}:${p.endpoint ?? ''}:${p.quota_driver ?? ''}:${p.thinkingKinds ?? ''}:${p.hasApiKey ? 1 : 0}:${p.workbuddySource ?? ''}:${p.resetTimezone ?? ''}:${models};`;
        }
        sig += '|q:';
        const quotas = snap.state?.quotas ?? {};
        for (const id in quotas) {
            if (!Object.prototype.hasOwnProperty.call(quotas, id))
                continue;
            const q = quotas[id];
            if (!q)
                continue;
            sig += `${id}:${typeof q.balance === 'number' ? 1 : 0}:${typeof q.remainingToday === 'number' ? 1 : 0}:${q.currency ?? ''}:${q.source ?? ''}:${q.status ?? ''}:${q.providerId ?? ''}:${q.driver ?? ''}:${q.dailyLimit ?? ''}:${typeof q.spentTodayUsd === 'number' ? q.spentTodayUsd.toFixed(2) : '-'}:${typeof q.spentMonthUsd === 'number' ? q.spentMonthUsd.toFixed(2) : '-'}:${q.cooldownUntil ? 1 : 0};`;
            if ((0, types_1.isWorkbuddyProviderId)(id) && q.freeQuota)
                sig += `wf:${id}:${hashUnknown(q.freeQuota)}`;
        }
        sig += `|ui:${(snap.state?.disabledProviders ?? []).join(',')}|pin:${(snap.state?.ui?.pinnedSlots ?? []).join(',')}`;
        if (snap.state?.providerPriority) {
            sig += `|prio:${snap.state.providerPriority.enabled ? 1 : 0},${(snap.state.providerPriority.order ?? []).join(',')}`;
        }
        if (snap.state?.subagentOverrides)
            sig += `|ov:${hashUnknown(snap.state.subagentOverrides)}`;
        if (snap.state?.subagentDefaults)
            sig += `|df:${hashUnknown(snap.state.subagentDefaults)}`;
        sig += '|act:';
        for (const a of snap.activeSubagents ?? []) {
            if (!a)
                continue;
            const an = a.anomaly;
            sig += `${a.id}:${a.status}:${a.source ?? ''}:${a.providerId ?? ''}:${a.modelId ?? ''}:${an ? `${an.kind},${an.severity},${an.message},${an.displayUntil ?? ''},${an.flashUntil ?? ''}` : ''};`;
        }
        sig += '|tk:';
        for (const t of snap.state?.tasks ?? []) {
            if (!t)
                continue;
            const tk = t.tokens ? `${t.tokens.input ?? ''},${t.tokens.output ?? ''},${t.tokens.cached ?? ''}` : '';
            sig += `${t.taskId}:${t.status}:${t.title ?? ''}:${t.provider ?? ''}:${t.model ?? ''}:${t.endedAt ?? ''}:${t.spent ?? ''}:${t.spentCredits ?? ''}:${tk}:${t.error ?? ''}:${t.compactionCount ?? 0}:${t.savedTokensEst ?? 0}:${(t.logs ?? []).length};`;
        }
        return sig;
    };
    const parseMetaAge = (raw) => {
        let suffix = '';
        let core = raw;
        if (core.endsWith(' ')) {
            suffix = ' ';
            core = core.slice(0, -1);
        }
        const match = core.match(/(^| \u00b7 )(\d+)s$/);
        if (match) {
            return {
                base: core.slice(0, core.length - match[0].length),
                sep: match[1],
                suffix,
                lastAgeSec: Number(match[2]),
            };
        }
        return { base: core, sep: '', suffix, lastAgeSec: 0 };
    };
    const formatMetaWithAge = (base, sep, ageSec) => {
        if (ageSec <= 0)
            return base;
        return base ? `${base}${sep || ' \u00b7 '}${ageSec}s` : `${ageSec}s`;
    };
    const cachePopoverLeaves = () => {
        clearPopoverLeafCaches();
        if (!popover)
            return;
        cachedDock = popover.querySelector('.agy-hub-dock');
        cachedKeystone = popover.querySelector('button.agy-hub-keystone');
        cachedKeystoneDots = cachedKeystone?.querySelector('.hub-dots') ?? null;
        cachedKeystonePill = cachedKeystone?.querySelector('.agy-hub-err-pill') ?? null;
        if (cachedDock) {
            const hasPerSourceWb = (snapshot?.providers ?? []).some((p) => p.id === types_1.WORKBUDDY_SOURCE_CN || p.id === types_1.WORKBUDDY_SOURCE_INTL);
            const buttons = cachedDock.querySelectorAll('button[data-agy-hub-control="select-provider"][data-agy-hub-value]');
            for (let i = 0; i < buttons.length; i++) {
                const btn = buttons[i];
                const id = btn.dataset.agyHubValue;
                if (!id || id === 'overview')
                    continue;
                const dotEl = btn.querySelector('.agy-hub-dock-dot');
                cachedDockButtons.push({
                    id,
                    btn,
                    dotEl,
                    status: dotEl ? dotEl.className.replace('agy-hub-dock-dot agy-hub-dock-dot--', '') : undefined,
                    unifiedWorkbuddy: btn.getAttribute('data-agy-hub-wb-unified') === 'true' ||
                        (hasPerSourceWb && (0, types_1.isHudWorkbuddyAlias)(id)),
                    dualFamily: (0, types_1.hudDualRegionFamilyOf)(btn.getAttribute('data-agy-hub-unified-family')) ?? undefined,
                });
            }
        }
        const selected = selectedProviderId || 'overview';
        if (selected === 'overview') {
            const header = popover.querySelector('.agy-hub-panel-head');
            cachedHeaderPill = header?.querySelector('.agy-hub-pill') ?? null;
            cachedOverviewHeadRate = popover.querySelector('.agy-hub-head-rate[data-agy-head-rate="overview"]');
        }
        else {
            cachedProviderName = popover.querySelector('.agy-hub-provider-name');
            cachedProviderHeadRate = popover.querySelector('.agy-hub-provider-head .agy-hub-head-rate');
            cachedProviderHeadDot = popover.querySelector('.agy-hub-provider-head .agy-hub-dot');
        }
        const heroCard = popover.querySelector('.agy-hub-hero-card');
        cachedHeroLabel = heroCard?.querySelector('.agy-hub-hero-label') ?? null;
        cachedHeroValue = heroCard?.querySelector('.agy-hub-hero-value') ?? null;
        cachedMetricsCards = {};
        const grids = popover.querySelectorAll('.agy-hub-tile-grid[data-agy-provider-metrics]');
        for (let i = 0; i < grids.length; i++) {
            const grid = grids[i];
            const key = grid.getAttribute('data-agy-provider-metrics') || '';
            if (!key)
                continue;
            const runTile = grid.querySelector('.agy-hub-tile--run');
            cachedMetricsCards[key] = {
                runValue: runTile?.querySelector('.agy-hub-tile-value') ?? null,
                runTile,
                runSubEl: runTile?.querySelector('.agy-hub-tile-sub') ?? null,
                tokensValue: grid.querySelector('.agy-hub-tile--tokens .agy-hub-tile-value') ?? null,
                spentValue: grid.querySelector('.agy-hub-tile--spent .agy-hub-tile-value') ?? null,
            };
        }
        const rows = popover.querySelectorAll('.agy-hub-prov-row');
        for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            const btn = row.querySelector('[data-agy-hub-control="select-provider"][data-agy-hub-value]');
            const id = btn?.getAttribute('data-agy-hub-value');
            if (!id)
                continue;
            const dotEl = row.querySelector('.agy-hub-dot');
            cachedProviderRows.push({
                id,
                row,
                nameEl: row.querySelector('.agy-hub-prov-name'),
                statusEl: row.querySelector('.agy-hub-prov-status'),
                dotEl,
                dotClass: dotEl?.getAttribute('class') ?? '',
                unifiedWorkbuddy: row.getAttribute('data-agy-hub-wb-unified') === 'true',
                dualFamily: (0, types_1.hudDualRegionFamilyOf)(row.getAttribute('data-agy-hub-unified-family')) ?? undefined,
            });
        }
        const snap = snapshot;
        const taskRows = popover.querySelectorAll('.agy-hub-task');
        for (let i = 0; i < taskRows.length; i++) {
            const row = taskRows[i];
            const activityId = row.getAttribute('data-agy-hub-activity');
            const taskId = row.getAttribute('data-agy-hub-task');
            const kind = activityId ? 'activity' : 'task';
            const id = activityId || taskId || '';
            if (!id)
                continue;
            let metaEl = null;
            for (let c = 0; c < row.children.length; c++) {
                const child = row.children[c];
                if (child.classList.contains('agy-hub-provider-meta')) {
                    metaEl = child;
                    break;
                }
            }
            if (!metaEl)
                continue;
            const metaHasElements = metaEl.childElementCount > 0;
            let metaTarget = metaEl;
            if (metaHasElements) {
                metaTarget = null;
                for (let c = 0; c < metaEl.childNodes.length; c++) {
                    const node = metaEl.childNodes[c];
                    if (node.nodeType === 3) {
                        metaTarget = node;
                        break;
                    }
                }
            }
            if (!metaTarget)
                continue;
            const raw = metaTarget.nodeType === 3
                ? metaTarget.nodeValue ?? ''
                : metaTarget.textContent ?? '';
            const parsed = parseMetaAge(raw);
            let startedAtMs = NaN;
            let active = false;
            if (kind === 'activity') {
                const activity = (snap?.activeSubagents ?? []).find((a) => a && a.id === id);
                if (activity) {
                    const rawStarted = activity.startedAt;
                    startedAtMs =
                        typeof rawStarted === 'number' ? rawStarted : Date.parse(String(rawStarted ?? ''));
                    active = activity.status === 'running' || activity.status === 'waiting';
                }
            }
            else {
                const task = (snap?.state?.tasks ?? []).find((t) => t && t.taskId === id);
                if (task) {
                    startedAtMs = Date.parse(task.startedAt ?? '');
                    active = task.status === 'running' || task.status === 'queued';
                }
            }
            cachedTaskRows.push({
                kind,
                id,
                row,
                metaTarget,
                metaHasElements,
                ageBase: parsed.base,
                ageSep: parsed.sep,
                ageSuffix: parsed.suffix,
                lastAgeSec: parsed.lastAgeSec,
                startedAtMs,
                active,
            });
        }
    };
    const toNonNegLive = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
    const formatUnitAmountLive = (value) => {
        if (!Number.isFinite(value) || value <= 0)
            return '0';
        const rounded = Math.round(value * 100) / 100;
        if (rounded === 0)
            return String(Math.round(value * 10000) / 10000);
        return String(rounded);
    };
    const formatOverallSpendLabelLive = (today) => {
        const usd = toNonNegLive(today?.costUsd);
        const cny = toNonNegLive(today?.costCny);
        const pts = toNonNegLive(today?.creditsSpent);
        const w5 = toNonNegLive(today?.window5hUnits);
        const parts = [];
        if (usd > 0)
            parts.push(`$${usd.toFixed(2)}`);
        if (cny > 0)
            parts.push(`\u00a5${cny.toFixed(2)}`);
        if (pts > 0)
            parts.push(`${formatUnitAmountLive(pts)} pts`);
        if (w5 > 0)
            parts.push(`${formatUnitAmountLive(w5)}\u00d75h`);
        return parts.length > 0 ? parts.join(' + ') : '$0.00';
    };
    const resolveHeaderRate = (snap) => {
        let live = 0;
        for (const a of snap?.activeSubagents ?? []) {
            if (!a)
                continue;
            if (a.status !== 'running' && a.status !== 'waiting')
                continue;
            if (typeof a.tokensPerSec === 'number' && Number.isFinite(a.tokensPerSec) && a.tokensPerSec > 0) {
                live += a.tokensPerSec;
            }
        }
        if (live > 0)
            return live;
        const snapSpeed = snap?.tokensPerSec;
        return typeof snapSpeed === 'number' && Number.isFinite(snapSpeed) && snapSpeed > 0 ? snapSpeed : 0;
    };
    const computeProviderMetricsFor = (providerId) => {
        const snap = snapshot;
        const ps = (0, types_1.hudLookupProviderEntry)(snap?.providerStats, providerId);
        if (ps) {
            const hasRate = typeof ps.cacheHitRate === 'number' && Number.isFinite(ps.cacheHitRate);
            return {
                runTokens: toNonNegLive(ps.runTokens),
                todayTokens: toNonNegLive(ps.todayTokens),
                tokensPerSec: toNonNegLive(ps.tokensPerSec),
                cacheText: hasRate
                    ? `${Math.round(Math.min(1, Math.max(0, ps.cacheHitRate)) * 100)}%`
                    : '\u2014',
            };
        }
        if (providerId === 'deepseek') {
            const stats = latestStats;
            let tokensPerSec = toNonNegLive(stats?.tokensPerSec);
            if (tokensPerSec <= 0 && snap) {
                let live = 0;
                for (const a of snap.activeSubagents ?? []) {
                    if (!a || a.providerId !== 'deepseek')
                        continue;
                    if (a.status !== 'running' && a.status !== 'waiting')
                        continue;
                    if (typeof a.tokensPerSec === 'number' && Number.isFinite(a.tokensPerSec) && a.tokensPerSec > 0) {
                        live += a.tokensPerSec;
                    }
                }
                tokensPerSec = live > 0 ? live : toNonNegLive(snap.tokensPerSec);
            }
            return {
                runTokens: toNonNegLive(stats?.session?.totalTokens),
                todayTokens: toNonNegLive(stats?.today?.totalTokens),
                tokensPerSec,
                cacheText: stats
                    ? (0, types_1.cacheRate)(stats.session?.cacheHitTokens ?? 0, stats.session?.cacheMissTokens ?? 0)
                    : '\u2014',
            };
        }
        return { runTokens: 0, todayTokens: 0, tokensPerSec: 0, cacheText: '\u2014' };
    };
    const computeOverviewRunMetrics = () => {
        const snap = snapshot;
        let runTokens = 0;
        for (const a of snap?.activeSubagents ?? []) {
            if (!a)
                continue;
            if (a.status !== 'running' && a.status !== 'waiting')
                continue;
            runTokens += toNonNegLive(a.totalTokens);
        }
        if (runTokens <= 0 && snap?.providerStats) {
            for (const id in snap.providerStats) {
                if (!Object.prototype.hasOwnProperty.call(snap.providerStats, id))
                    continue;
                const ps = snap.providerStats[id];
                if (ps)
                    runTokens += toNonNegLive(ps.runTokens);
            }
        }
        if (runTokens <= 0)
            runTokens = toNonNegLive(latestStats?.session?.totalTokens);
        const rate = (0, types_1.cacheRate)(latestStats?.session?.cacheHitTokens ?? 0, latestStats?.session?.cacheMissTokens ?? 0);
        return { runTokens, ...(rate !== '\u2014' ? { runSub: `${rate} cache` } : {}) };
    };
    const computeOverviewRangeMetrics = (range) => {
        const snap = snapshot;
        const summary = snap?.windowStats?.overall?.[range];
        let tokens;
        if (summary && typeof summary.tokens === 'number' && Number.isFinite(summary.tokens)) {
            tokens = summary.tokens;
        }
        if (tokens === undefined && range === 'today') {
            const legacy = latestStats?.today?.totalTokens;
            if (typeof legacy === 'number' && Number.isFinite(legacy) && legacy > 0) {
                tokens = legacy;
            }
            else if (snap?.providerStats) {
                tokens = 0;
                for (const id in snap.providerStats) {
                    if (!Object.prototype.hasOwnProperty.call(snap.providerStats, id))
                        continue;
                    const ps = snap.providerStats[id];
                    if (ps)
                        tokens += toNonNegLive(ps.todayTokens);
                }
            }
        }
        const spendRaw = summary?.spendLabel;
        const spendLabel = typeof spendRaw === 'string' && spendRaw.trim() ? spendRaw.trim() : '\u2014';
        return { tokens: tokens ?? 0, spendLabel };
    };
    const computeHeroFor = (providerId) => {
        const snap = snapshot;
        if (!snap)
            return null;
        const provider = snap.providers.find((p) => p.id === providerId) ||
            snap.providers.find((p) => (0, types_1.hudProviderIdsMatch)(p.id, providerId));
        if (!provider || (0, types_1.isWorkbuddyProviderId)(provider.id))
            return null;
        const quota = (0, types_1.hudLookupProviderEntry)(snap.state?.quotas, provider.id);
        let hero = '--';
        let heroLabel = 'Balance';
        const dsBalance = latestStats?.balance;
        const dsBalanceAvailable = provider.id === 'deepseek' &&
            dsBalance?.isAvailable === true &&
            dsBalance.totalBalance !== null &&
            dsBalance.totalBalance !== undefined;
        if (dsBalanceAvailable && dsBalance) {
            hero = `${(0, types_1.currencySymbol)(dsBalance.currency)}${dsBalance.totalBalance}`;
            heroLabel = 'Balance';
        }
        else if (quota) {
            if (typeof quota.balance === 'number') {
                hero =
                    quota.currency === 'credits'
                        ? `${quota.balance} ${quota.balance === 1 ? 'credit' : 'credits'}`
                        : `${quota.currency || ''}${quota.balance}`;
                heroLabel = 'Balance';
            }
            else if (typeof quota.remainingToday === 'number') {
                hero = String(quota.remainingToday);
                heroLabel = 'Remaining Today';
            }
        }
        else if (provider.id === 'deepseek') {
            const b = latestStats?.balance;
            if (b && b.isAvailable && b.totalBalance !== null && b.totalBalance !== undefined) {
                hero = `${(0, types_1.currencySymbol)(b.currency)}${b.totalBalance}`;
                heroLabel = 'Balance';
            }
            else {
                const bal = snap.state?.deepseek?.balanceCny;
                if (typeof bal === 'number') {
                    hero = `\u00a5${bal}`;
                    heroLabel = 'Balance';
                }
            }
        }
        return { hero, heroLabel };
    };
    const statusDotClassFor = (provider) => {
        if (!provider.configured)
            return 'agy-hub-dot--idle';
        const quota = (0, types_1.hudLookupProviderEntry)(snapshot?.state?.quotas, provider.id);
        if (quota && quota.status === 'cooldown')
            return 'agy-hub-dot--cooldown';
        if (quota && quota.status === 'warn')
            return 'agy-hub-dot--warn';
        return 'agy-hub-dot--ok';
    };
    const computeDockStatusMap = () => {
        const map = {};
        const snap = snapshot;
        if (!snap)
            return map;
        const activities = snap.activeSubagents ?? [];
        for (const p of snap.providers ?? []) {
            if (!p || !p.configured)
                continue;
            let status;
            for (const a of activities) {
                if (a &&
                    (0, types_1.hudProviderIdsMatch)(a.providerId, p.id) &&
                    (a.status === 'running' || a.status === 'waiting')) {
                    status = 'running';
                    break;
                }
            }
            if (!status) {
                const quota = (0, types_1.hudLookupProviderEntry)(snap.state?.quotas, p.id);
                if (quota) {
                    if (quota.status === 'cooldown')
                        status = 'cooldown';
                    else if (quota.status === 'warn')
                        status = 'warn';
                }
            }
            map[p.id] = status || 'ok';
        }
        return map;
    };
    const computeOverviewRowStatus = (provider, snap, now) => {
        const quota = (0, types_1.hudLookupProviderEntry)(snap.state?.quotas, provider.id);
        const until = quota?.cooldownUntil ||
            (0, types_1.hudLookupProviderEntry)(snap.state?.cooldowns, provider.id)?.until;
        const cooling = (0, types_1.isCoolingDown)(until, now);
        if (cooling) {
            return { meta: `cooldown ${(0, types_1.formatCountdown)(until, now)}`.trim(), cooling, until };
        }
        let status = '';
        if (quota) {
            if (quota.balance !== undefined && typeof quota.balance === 'number') {
                status = `${quota.currency || ''}${quota.balance}`;
            }
            else if (typeof quota.remainingToday === 'number') {
                status = `${quota.remainingToday} left`;
            }
        }
        if (!status && provider.id === 'deepseek') {
            const bal = snap.state?.deepseek?.balanceCny;
            const balObj = typeof bal === 'number'
                ? {
                    isAvailable: true,
                    currency: 'CNY',
                    totalBalance: String(bal),
                    grantedBalance: null,
                    toppedUpBalance: null,
                    fetchedAt: null,
                    refreshing: false,
                }
                : null;
            const b = (0, types_1.balanceText)(balObj);
            if (b !== '--')
                status = b;
        }
        if (!status)
            status = provider.configured ? 'ready' : 'unconfigured';
        return { meta: status, cooling, until };
    };
    const computeActivityMetaText = (activity, now) => {
        const speed = activity.tokensPerSec !== undefined && Number.isFinite(activity.tokensPerSec)
            ? `${activity.tokensPerSec.toFixed(1)} tok/s`
            : '';
        const context = activity.contextUsagePct !== undefined && Number.isFinite(activity.contextUsagePct)
            ? `ctx ${Math.round(activity.contextUsagePct)}%`
            : '';
        const tokens = `in ${(0, types_1.formatTokens)(activity.inputTokens)} \u00b7 out ${(0, types_1.formatTokens)(activity.outputTokens)}`;
        const age = Math.max(0, Math.round((now - activity.startedAt) / 1000));
        return [
            activity.source,
            (0, types_1.shortName)(activity.providerId, 12),
            (0, types_1.shortName)(activity.modelId, 18),
            speed,
            context,
            tokens,
            Number.isFinite(age) && age ? `${age}s` : '',
        ]
            .filter(Boolean)
            .join(' \u00b7 ');
    };
    const computeTaskMetaText = (task, now) => {
        const tokens = task.tokens
            ? `in ${(0, types_1.formatTokens)(task.tokens.input)} \u00b7 out ${(0, types_1.formatTokens)(task.tokens.output)}`
            : '';
        const spent = task.spent ?? (task.spentCredits !== undefined ? `${task.spentCredits} cr` : '');
        const age = Math.max(0, Math.round((now - Date.parse(task.startedAt || '')) / 1000));
        return [
            task.tier,
            task.provider,
            (0, types_1.shortName)(task.model, 18),
            spent,
            tokens,
            Number.isFinite(age) && age ? `${age}s` : '',
        ]
            .filter(Boolean)
            .join(' \u00b7 ');
    };
    const patchTaskMetaLeaf = (leaf, meta) => {
        if (!leaf.metaTarget)
            return;
        const next = meta + leaf.ageSuffix;
        if (leaf.metaTarget.nodeType === 3)
            writeLeafTextNode(leaf.metaTarget, next);
        else
            writeLeafText(leaf.metaTarget, next);
        const parsed = parseMetaAge(meta);
        leaf.ageBase = parsed.base;
        leaf.ageSep = parsed.sep;
        leaf.lastAgeSec = parsed.lastAgeSec;
    };
    const patchOpenPopoverValues = (now) => {
        const snap = snapshot;
        if (!snap || !popover || !popoverRenderedOnce)
            return;
        const visual = getResolvedVisualState(now);
        const activities = snap.activeSubagents ?? [];
        let activeCount = 0;
        for (const a of activities) {
            if (a && (a.status === 'running' || a.status === 'waiting'))
                activeCount++;
        }
        const errorCount = Math.max(0, Number(snap.errorAgentCount || 0));
        const pillClass = errorCount > 0
            ? 'agy-hub-pill--err'
            : activeCount > 0
                ? 'agy-hub-pill--active'
                : 'agy-hub-pill--idle';
        const pillText = errorCount > 0
            ? `${errorCount} error${errorCount === 1 ? '' : 's'}`
            : activeCount > 0
                ? `${activeCount} active`
                : 'Idle';
        if (cachedHeaderPill) {
            writeLeafClassExact(cachedHeaderPill, `agy-hub-pill ${pillClass}`);
            writeLeafText(cachedHeaderPill, pillText);
        }
        if (cachedOverviewHeadRate) {
            writeLeafText(cachedOverviewHeadRate, (0, overviewPanel_1.formatTokenSpeed)(resolveHeaderRate(snap)));
        }
        const selectedWbSource = (0, types_1.isWorkbuddyProviderId)(selectedProviderId)
            ? activeWorkbuddySourceId()
            : null;
        const selectedProvider = (selectedWbSource
            ? snap.providers.find((p) => (0, types_1.hudProviderIdsMatch)(p.id, selectedWbSource))
            : undefined) ||
            snap.providers.find((p) => p.id === selectedProviderId) ||
            snap.providers.find((p) => (0, types_1.hudProviderIdsMatch)(p.id, selectedProviderId)) ||
            null;
        if (selectedProvider) {
            if (cachedProviderName) {
                writeLeafText(cachedProviderName, (0, types_1.isWorkbuddyProviderId)(selectedProvider.id)
                    ? 'WorkBuddy'
                    : selectedProvider.label || selectedProvider.id);
            }
            if (cachedProviderHeadRate) {
                writeLeafText(cachedProviderHeadRate, (0, overviewPanel_1.formatTokenSpeed)(computeProviderMetricsFor(selectedProvider.id).tokensPerSec));
            }
            if (cachedProviderHeadDot) {
                writeLeafClassExact(cachedProviderHeadDot, `agy-hub-dot ${statusDotClassFor(selectedProvider)}`);
            }
        }
        if (cachedHeroValue || cachedHeroLabel) {
            const hero = computeHeroFor(selectedProviderId);
            if (hero) {
                writeLeafText(cachedHeroLabel, hero.heroLabel);
                writeLeafText(cachedHeroValue, hero.hero);
            }
        }
        for (const key in cachedMetricsCards) {
            if (!Object.prototype.hasOwnProperty.call(cachedMetricsCards, key))
                continue;
            const card = cachedMetricsCards[key];
            let runTokens = 0;
            let runSub;
            let tokens = 0;
            let spendLabel = '\u2014';
            if (key === 'overview') {
                const run = computeOverviewRunMetrics();
                runTokens = run.runTokens;
                runSub = run.runSub;
                const selected = computeOverviewRangeMetrics(metricRange);
                tokens = selected.tokens;
                spendLabel = selected.spendLabel;
            }
            else {
                const metrics = computeProviderMetricsFor(key);
                runTokens = metrics.runTokens;
                if (metrics.cacheText && metrics.cacheText !== '\u2014')
                    runSub = `${metrics.cacheText} cache`;
                const summary = (0, types_1.hudLookupProviderEntry)(snap.windowStats?.byProvider, key)?.[metricRange];
                let rangeTokens;
                if (summary && typeof summary.tokens === 'number' && Number.isFinite(summary.tokens)) {
                    rangeTokens = summary.tokens;
                }
                else if (metricRange === 'today') {
                    rangeTokens = metrics.todayTokens;
                }
                tokens = rangeTokens ?? 0;
                const spendRaw = summary?.spendLabel;
                spendLabel = typeof spendRaw === 'string' && spendRaw.trim() ? spendRaw.trim() : '\u2014';
            }
            writeLeafText(card.runValue, (0, types_1.formatTokens)(runTokens));
            writeLeafText(card.tokensValue, (0, types_1.formatTokens)(tokens));
            writeLeafText(card.spentValue, spendLabel || '\u2014');
            if (runSub) {
                if (!card.runSubEl && card.runTile) {
                    const span = doc.createElement('span');
                    span.className = 'agy-hub-tile-sub';
                    card.runTile.appendChild(span);
                    card.runSubEl = span;
                    leafWrites++;
                }
                writeLeafText(card.runSubEl, runSub);
            }
            else if (card.runSubEl) {
                card.runSubEl.remove();
                card.runSubEl = null;
                leafWrites++;
            }
        }
        for (const leaf of cachedProviderRows) {
            if (leaf.dualFamily) {
                const family = leaf.dualFamily;
                const familyProviders = (snap.providers ?? []).filter((p) => (0, types_1.hudDualRegionFamilyOf)(p.id) === family);
                const selectedInFamily = (0, types_1.hudDualRegionFamilyMatch)(selectedProviderId, family);
                const provider = selectedInFamily
                    ? (snap.providers ?? []).find((p) => p.id === selectedProviderId) ?? familyProviders[0]
                    : (snap.providers ?? []).find((p) => p.id === leaf.id) ?? familyProviders[0];
                if (!provider)
                    continue;
                if (leaf.nameEl)
                    writeLeafText(leaf.nameEl, family === 'qoder' ? 'Qoder' : 'Trae');
                const status = computeOverviewRowStatus(provider, snap, now);
                const active = (0, types_1.hudDualRegionFamilyMatch)(provider.id, selectedProviderId);
                const rowClass = `agy-hub-prov-row` +
                    (active ? ' agy-hub-prov-row--active' : '') +
                    (status.cooling ? ' agy-hub-cooldown' : '');
                writeLeafClassExact(leaf.row, rowClass);
                if (leaf.statusEl)
                    writeLeafText(leaf.statusEl, status.meta);
                if (leaf.dotEl) {
                    const dotClass = !provider.configured
                        ? 'agy-hub-dot--idle'
                        : status.cooling
                            ? 'agy-hub-dot--cooldown'
                            : 'agy-hub-dot--ok';
                    const nextDot = `agy-hub-dot ${dotClass}`;
                    if (leaf.dotClass !== nextDot) {
                        writeLeafClassExact(leaf.dotEl, nextDot);
                        leaf.dotClass = nextDot;
                    }
                }
                if (selectedInFamily && provider.id !== leaf.id) {
                    const selectBtn = leaf.row.querySelector('[data-agy-hub-control="select-provider"][data-agy-hub-value]');
                    if (selectBtn)
                        writeLeafAttr(selectBtn, 'data-agy-hub-value', provider.id);
                    const pinBtn = leaf.row.querySelector('[data-agy-hub-control="pin"]');
                    if (pinBtn)
                        writeLeafAttr(pinBtn, 'data-agy-hub-value', provider.id);
                    writeLeafAttr(leaf.row, 'data-agy-hub-provider-id', provider.id);
                    leaf.id = provider.id;
                }
                continue;
            }
            if (leaf.unifiedWorkbuddy) {
                const activeWbSource = activeWorkbuddySourceId();
                const provider = (snap.providers ?? []).find((p) => (0, types_1.hudProviderIdsMatch)(p.id, activeWbSource)) ??
                    (snap.providers ?? []).find((p) => (0, types_1.isWorkbuddyProviderId)(p.id));
                if (!provider)
                    continue;
                if (leaf.nameEl)
                    writeLeafText(leaf.nameEl, 'WorkBuddy');
                const status = computeOverviewRowStatus(provider, snap, now);
                const active = (0, types_1.hudWorkbuddyGroupMatch)(provider.id, selectedProviderId);
                const rowClass = `agy-hub-prov-row` +
                    (active ? ' agy-hub-prov-row--active' : '') +
                    (status.cooling ? ' agy-hub-cooldown' : '');
                writeLeafClassExact(leaf.row, rowClass);
                if (leaf.statusEl)
                    writeLeafText(leaf.statusEl, status.meta);
                if (leaf.dotEl) {
                    const dotClass = !provider.configured
                        ? 'agy-hub-dot--idle'
                        : status.cooling
                            ? 'agy-hub-dot--cooldown'
                            : 'agy-hub-dot--ok';
                    const nextDot = `agy-hub-dot ${dotClass}`;
                    if (leaf.dotClass !== nextDot) {
                        writeLeafClassExact(leaf.dotEl, nextDot);
                        leaf.dotClass = nextDot;
                    }
                }
                continue;
            }
            const provider = (snap.providers ?? []).find((p) => p.id === leaf.id) ||
                (snap.providers ?? []).find((p) => (0, types_1.hudProviderIdsMatch)(p.id, leaf.id));
            if (!provider)
                continue;
            if (leaf.nameEl)
                writeLeafText(leaf.nameEl, provider.label || provider.id);
            const status = computeOverviewRowStatus(provider, snap, now);
            const active = provider.id === selectedProviderId || (0, types_1.hudProviderIdsMatch)(provider.id, selectedProviderId);
            const rowClass = `agy-hub-prov-row` +
                (active ? ' agy-hub-prov-row--active' : '') +
                (status.cooling ? ' agy-hub-cooldown' : '');
            writeLeafClassExact(leaf.row, rowClass);
            if (leaf.statusEl)
                writeLeafText(leaf.statusEl, status.meta);
            if (leaf.dotEl) {
                const dotClass = !provider.configured
                    ? 'agy-hub-dot--idle'
                    : status.cooling
                        ? 'agy-hub-dot--cooldown'
                        : 'agy-hub-dot--ok';
                const nextDot = `agy-hub-dot ${dotClass}`;
                if (leaf.dotClass !== nextDot) {
                    writeLeafClassExact(leaf.dotEl, nextDot);
                    leaf.dotClass = nextDot;
                }
            }
        }
        if (cachedKeystone) {
            const dockStatus = computeDockStatusMap();
            const keystone = (0, sourceDock_1.resolveKeystoneVisual)({
                visualState: visual ?? undefined,
                errorAgentCount: snap.errorAgentCount,
                providerStatus: dockStatus,
            });
            const pinned = snap.state?.ui?.pinnedSlots ?? [];
            const overviewActive = selectedProviderId === 'overview';
            const viewingNonPreset = selectedProviderId !== 'overview' &&
                !pinned.includes(selectedProviderId) &&
                !pinned.some((id) => (0, types_1.hudWorkbuddyGroupMatch)(id, selectedProviderId) ||
                    (0, types_1.hudDualRegionFamilyMatch)(id, selectedProviderId));
            const overviewClasses = 'agy-hub-dock-btn agy-hub-rail-overview agy-hub-keystone' +
                (overviewActive ? ' agy-hub-dock-btn--active' : '') +
                (viewingNonPreset ? ' agy-hub-dock-parent' : '');
            writeLeafClassExact(cachedKeystone, overviewClasses);
            writeLeafAttr(cachedKeystone, 'data-running', keystone.running ? 'true' : 'false');
            writeLeafAttr(cachedKeystone, 'data-locked', keystone.locked ? 'true' : 'false');
            writeLeafAttr(cachedKeystone, 'data-concurrency', String(keystone.activeCount));
            if (keystone.anomaly)
                writeLeafAttr(cachedKeystone, 'data-anomaly', keystone.anomaly);
            else
                removeLeafAttr(cachedKeystone, 'data-anomaly');
            if (keystone.phase)
                writeLeafAttr(cachedKeystone, 'data-phase', keystone.phase);
            else
                removeLeafAttr(cachedKeystone, 'data-phase');
            if (keystone.running) {
                const count = Math.min(4, Math.max(1, keystone.activeCount || (keystone.phase === 'parallel' ? 2 : 1)));
                if (!cachedKeystoneDots) {
                    const dots = doc.createElement('span');
                    dots.className = 'hub-dots';
                    dots.setAttribute('data-count', String(count));
                    dots.setAttribute('aria-hidden', 'true');
                    for (let i = 0; i < count; i++) {
                        const dot = doc.createElement('i');
                        dot.className = 'hub-dot';
                        dots.appendChild(dot);
                    }
                    const shape = cachedKeystone.querySelector('.agy-hub-keystone-shape') || cachedKeystone;
                    shape.appendChild(dots);
                    cachedKeystoneDots = dots;
                    leafWrites++;
                }
                else {
                    writeLeafAttr(cachedKeystoneDots, 'data-count', String(count));
                    while (cachedKeystoneDots.childElementCount < count) {
                        const dot = doc.createElement('i');
                        dot.className = 'hub-dot';
                        cachedKeystoneDots.appendChild(dot);
                        leafWrites++;
                    }
                    while (cachedKeystoneDots.childElementCount > count) {
                        cachedKeystoneDots.lastElementChild?.remove();
                        leafWrites++;
                    }
                }
            }
            else if (cachedKeystoneDots) {
                cachedKeystoneDots.remove();
                cachedKeystoneDots = null;
                leafWrites++;
            }
            if (errorCount > 0) {
                if (!cachedKeystonePill) {
                    const pill = doc.createElement('span');
                    pill.className = 'agy-hub-err-pill';
                    cachedKeystone.appendChild(pill);
                    cachedKeystonePill = pill;
                    leafWrites++;
                }
                writeLeafAttr(cachedKeystonePill, 'aria-label', `${errorCount} ${errorCount === 1 ? 'error' : 'errors'}`);
                writeLeafText(cachedKeystonePill, errorCount > 99 ? '99+' : String(errorCount));
            }
            else if (cachedKeystonePill) {
                cachedKeystonePill.remove();
                cachedKeystonePill = null;
                leafWrites++;
            }
            const disabledIds = snap.state?.disabledProviders ?? [];
            for (const leaf of cachedDockButtons) {
                const leafFamily = leaf.dualFamily;
                const isDualFamilyLeaf = leafFamily !== undefined;
                const isUnifiedWorkbuddyLeaf = !isDualFamilyLeaf &&
                    (leaf.unifiedWorkbuddy === true ||
                        ((snap.providers ?? []).some((p) => p.id === types_1.WORKBUDDY_SOURCE_CN || p.id === types_1.WORKBUDDY_SOURCE_INTL) &&
                            (0, types_1.isHudWorkbuddyAlias)(leaf.id)));
                let provider;
                if (isDualFamilyLeaf) {
                    const familyProviders = (snap.providers ?? []).filter((p) => (0, types_1.hudDualRegionFamilyOf)(p.id) === leafFamily);
                    if ((0, types_1.hudDualRegionFamilyMatch)(selectedProviderId, leafFamily)) {
                        provider =
                            (snap.providers ?? []).find((p) => p.id === selectedProviderId) ??
                                familyProviders[0];
                        if (provider) {
                            writeLeafAttr(leaf.btn, 'data-agy-hub-value', selectedProviderId);
                            leaf.id = selectedProviderId;
                        }
                    }
                    else {
                        provider =
                            (snap.providers ?? []).find((p) => p.id === leaf.id) ?? familyProviders[0];
                    }
                }
                else {
                    provider = isUnifiedWorkbuddyLeaf
                        ? ((snap.providers ?? []).find((p) => (0, types_1.hudProviderIdsMatch)(p.id, leaf.id)) ??
                            (snap.providers ?? []).find((p) => (0, types_1.isWorkbuddyProviderId)(p.id)))
                        : (snap.providers ?? []).find((p) => p.id === leaf.id) ||
                            (snap.providers ?? []).find((p) => (0, types_1.hudProviderIdsMatch)(p.id, leaf.id));
                }
                if (!provider)
                    continue;
                const disabled = isDualFamilyLeaf
                    ? disabledIds.includes(provider.id) ||
                        disabledIds.some((id) => (0, types_1.hudProviderIdsMatch)(id, provider.id) ||
                            (0, types_1.hudDualRegionFamilyMatch)(id, provider.id))
                    : disabledIds.includes(provider.id) ||
                        disabledIds.some((id) => (0, types_1.hudProviderIdsMatch)(id, provider.id));
                const label = isDualFamilyLeaf
                    ? leafFamily === 'qoder'
                        ? 'Qoder'
                        : 'Trae'
                    : isUnifiedWorkbuddyLeaf
                        ? 'WorkBuddy'
                        : provider.label || provider.id;
                const title = disabled ? `${label} (Disabled)` : label;
                writeLeafAttr(leaf.btn, 'title', title);
                writeLeafAttr(leaf.btn, 'aria-label', title);
                const isActive = isDualFamilyLeaf
                    ? (0, types_1.hudDualRegionFamilyMatch)(provider.id, selectedProviderId)
                    : isUnifiedWorkbuddyLeaf
                        ? (0, types_1.hudWorkbuddyGroupMatch)(provider.id, selectedProviderId)
                        : provider.id === selectedProviderId || (0, types_1.hudProviderIdsMatch)(provider.id, selectedProviderId);
                const btnClass = 'agy-hub-dock-btn' +
                    (isActive ? ' agy-hub-dock-btn--active' : '') +
                    (disabled ? ' agy-hub-dock-btn--disabled' : '');
                writeLeafClassExact(leaf.btn, btnClass);
                const status = (0, types_1.hudLookupProviderEntry)(dockStatus, provider.id);
                if (status) {
                    if (!leaf.dotEl) {
                        const dot = doc.createElement('span');
                        dot.className = `agy-hub-dock-dot agy-hub-dock-dot--${status}`;
                        dot.setAttribute('aria-hidden', 'true');
                        const wbAlert = leaf.btn.querySelector('.agy-hub-wb-alert-dot');
                        if (wbAlert)
                            leaf.btn.insertBefore(dot, wbAlert);
                        else
                            leaf.btn.appendChild(dot);
                        leaf.dotEl = dot;
                        leaf.status = status;
                        leafWrites++;
                    }
                    else if (leaf.status !== status) {
                        writeLeafClassExact(leaf.dotEl, `agy-hub-dock-dot agy-hub-dock-dot--${status}`);
                        leaf.status = status;
                    }
                }
                else if (leaf.dotEl) {
                    leaf.dotEl.remove();
                    leaf.dotEl = null;
                    leaf.status = undefined;
                    leafWrites++;
                }
            }
        }
        for (const leaf of cachedTaskRows) {
            if (leaf.kind === 'activity') {
                const activity = activities.find((a) => a && a.id === leaf.id);
                if (!activity)
                    continue;
                const meta = computeActivityMetaText(activity, now);
                patchTaskMetaLeaf(leaf, meta);
                const rawStarted = activity.startedAt;
                leaf.startedAtMs =
                    typeof rawStarted === 'number' ? rawStarted : Date.parse(String(rawStarted ?? ''));
                leaf.active = activity.status === 'running' || activity.status === 'waiting';
            }
            else {
                const task = (snap.state?.tasks ?? []).find((t) => t && t.taskId === leaf.id);
                if (!task)
                    continue;
                patchTaskMetaLeaf(leaf, computeTaskMetaText(task, now));
                leaf.startedAtMs = Date.parse(task.startedAt ?? '');
                leaf.active = task.status === 'running' || task.status === 'queued';
            }
        }
    };
    const renderPopover = (options = {}) => {
        renderPopoverCalls++;
        hideGroupHoverTip();
        if (!popover) {
            syncFreeAuthCountdown();
            return;
        }
        syncTaskDetailFromSnapshot();
        const isOpen = popover.classList.contains('agy-ds-pop-open');
        const now = nowFn();
        if (popoverRenderedOnce && !isOpen && closedPopoverRenderBudget <= 0) {
            popoverDirty = true;
            // Background pushes/ticks must leave the closed popover DOM untouched.
            if (options.background === true) {
                syncFreeAuthCountdown();
                return;
            }
            if (mountedShell && mountedShell.isConnected && snapshot) {
                patchOpenPopoverValues(now);
                if (liveMotionAttachDirty)
                    attachLiveMotionRoots();
            }
            syncFreeAuthCountdown();
            return;
        }
        const visualState = getResolvedVisualState(now) ?? undefined;
        const sig = computePopoverStructureSig(now);
        if (popoverRenderedOnce && mountedShell && mountedShell.isConnected && sig === lastPopoverStructureSig) {
            patchOpenPopoverValues(now);
            if (liveMotionAttachDirty)
                attachLiveMotionRoots();
            popoverDirty = false;
            syncFreeAuthCountdown();
            return;
        }
        const prevBody = popover.querySelector('.agy-hub-panel-body');
        const prevScrollTop = prevBody ? prevBody.scrollTop : 0;
        const cardDeps = {
            stats: latestStats,
            snapshot,
            subagentConfig,
            now,
            selectedProviderId,
            analyticsSeries,
            analyticsRange,
            analyticsMetric,
            analyticsLoading,
            statsExpanded,
            metricRange,
            iconUrls: iconHydrator.urls,
            taskDrawerHtml: snapshot
                ? (0, taskDrawer_1.renderTaskDrawer)(snapshot, now, (0, types_1.isWorkbuddyProviderId)(selectedProviderId) ? activeWorkbuddySourceId() : selectedProviderId, taskDetailState)
                : '',
            workbuddySnapshot,
            workbuddySnapshots,
            activeWorkbuddySourceId: activeWorkbuddySourceId(),
            wbLoginStatusBySource,
            wbModelDropdownOpen,
            wbEditingModelId,
            wbLoginModalOpen,
            wbLoginStatus,
            wbLoginStatusKind,
            visualState,
            addProviderOpen,
            addProviderKind,
            addProviderDraft,
            addProviderApiFormat,
            addProviderDiscoveredModels,
            addProviderSelectedModels,
            addProviderFetching,
            addProviderFetchError,
            providerFetchStatus,
            providerPricingStatus,
            providerPriceEditOpen,
            providerPriceEditModelId,
            providerContextMenu,
            priorityModalOpen,
            activeSessionId,
            hudScopeMode,
            providerSearchQuery,
            connectionCheckBusy,
            connectionCheckModal,
            groupModalOpen,
            swarmModalOpen,
            groupModalQuery,
            groupBatchStatus,
            groupSelectedIds,
            groupDraftName,
            groupProbeStatus,
            groupDispatchTasks,
            freeBatchStatus,
            providerAuthBusy: providerAuthBusy ?? undefined,
            providerAuthStatus,
            freeAuthSession: currentFreeAuthSession(),
            lowPrivacyStatus,
            traeWorkerBusy,
            traeWorkerStatusText,
            providerConnectionTests,
        };
        let freshDockHtml = '';
        let freshPanelHtml = '';
        let shellHtml = '';
        popoverHtmlBuilds++;
        try {
            freshDockHtml = snapshot ? (0, providerCards_1.renderSourceRail)(cardDeps) : '';
            freshPanelHtml = (0, providerCards_1.renderHubPanel)(cardDeps);
            shellHtml =
                `<div class="agy-hub-shell">` +
                    freshDockHtml +
                    `<section class="agy-hub-panel">${freshPanelHtml}</section>` +
                    `</div>`;
        }
        catch {
            popover.innerHTML = '';
            lastPanelHtml = null;
            lastDockHtml = null;
            clearPopoverLeafCaches();
            mountedShell = null;
            lastPopoverStructureSig = '';
            popoverDirty = false;
            popoverRenderedOnce = snapshot !== null;
            syncFreeAuthCountdown();
            return;
        }
        const existingShell = mountedShell && mountedShell.isConnected ? mountedShell : popover.querySelector('.agy-hub-shell');
        const existingDock = existingShell?.querySelector('.agy-hub-dock');
        const existingKeystone = existingDock?.querySelector('button.agy-hub-keystone');
        const existingPanel = existingShell?.querySelector('section.agy-hub-panel');
        let patchedIncremental = false;
        let domChanged = false;
        const activeEl = doc.activeElement;
        if (existingShell && existingPanel) {
            const tmp = doc.createElement('div');
            try {
                tmp.innerHTML = shellHtml;
            }
            catch {
                tmp.innerHTML = '';
            }
            const freshPanel = tmp.querySelector('section.agy-hub-panel');
            const freshDock = tmp.querySelector('.agy-hub-dock');
            const freshKeystone = freshDock?.querySelector('button.agy-hub-keystone');
            const canPatchDock = !snapshot || Boolean(existingDock && existingKeystone && freshDock && freshKeystone);
            if (freshPanel && canPatchDock) {
                if (snapshot) {
                    if (lastDockHtml !== freshDockHtml) {
                        patchMountedDock(existingDock, existingKeystone, freshDock, freshKeystone, activeEl);
                        lastDockHtml = freshDockHtml;
                        domChanged = true;
                    }
                }
                else if (existingDock) {
                    existingDock.remove();
                    lastDockHtml = '';
                    domChanged = true;
                }
                else if (lastDockHtml !== '') {
                    lastDockHtml = '';
                }
                if (patchMountedPanel(existingPanel, freshPanel, freshPanelHtml, options.background !== true)) {
                    domChanged = true;
                }
                patchedIncremental = true;
            }
        }
        if (!patchedIncremental) {
            popover.innerHTML = shellHtml;
            lastPanelHtml = freshPanelHtml;
            lastDockHtml = freshDockHtml;
            domChanged = true;
        }
        const nextBody = popover.querySelector('.agy-hub-panel-body');
        if (nextBody && nextBody.scrollTop !== prevScrollTop)
            nextBody.scrollTop = prevScrollTop;
        if (domChanged)
            void iconHydrator.hydrate(popover);
        const menuHtml = (0, overviewPanel_1.renderProviderContextMenu)(cardDeps);
        const existingMenuLayer = popover.querySelector('.agy-hub-menu-layer');
        if (!menuHtml) {
            if (existingMenuLayer)
                existingMenuLayer.remove();
        }
        else if (existingMenuLayer) {
            if (existingMenuLayer.innerHTML !== menuHtml)
                existingMenuLayer.innerHTML = menuHtml;
        }
        else {
            const menuLayer = doc.createElement('div');
            menuLayer.className = 'agy-hub-menu-layer';
            menuLayer.innerHTML = menuHtml;
            popover.appendChild(menuLayer);
            domChanged = true;
        }
        mountedShell = popover.querySelector('.agy-hub-shell');
        cachePopoverLeaves();
        lastPopoverStructureSig = sig;
        if (domChanged || liveMotionAttachDirty) {
            liveMotionAttachDirty = true;
            attachLiveMotionRoots();
        }
        popoverDirty = false;
        popoverRenderedOnce = snapshot !== null;
        syncFreeAuthCountdown();
    };
    const renderAnalyticsWindow = () => {
        if (!analyticsPopover)
            return;
        const isGlobal = selectedProviderId === 'overview';
        const provider = snapshot?.providers.find((p) => p.id === selectedProviderId) || null;
        try {
            analyticsPopover.innerHTML = (0, analyticsPopover_1.renderAnalyticsPopover)({
                providerId: selectedProviderId,
                providerLabel: isGlobal ? 'Overview' : provider?.label || selectedProviderId,
                iconUrls: iconHydrator.urls,
                endpoint: provider?.endpoint,
                series: analyticsSeries,
                range: analyticsRange,
                metric: analyticsMetric,
                loading: analyticsLoading,
            });
        }
        catch {
            analyticsPopover.innerHTML = '';
        }
        if (popover) {
            const popoverZ = parseInt(popover.style.zIndex || '', 10) || 0;
            const badgeZ = badge ? parseInt(badge.style.zIndex || '', 10) || 0 : 0;
            analyticsPopover.style.zIndex = String(Math.max(analyticsPopover_1.HUD_ANALYTICS_Z_INDEX, popoverZ + 1, badgeZ + 1));
        }
        else {
            analyticsPopover.style.zIndex = String(analyticsPopover_1.HUD_ANALYTICS_Z_INDEX);
        }
        void iconHydrator.hydrate(analyticsPopover);
        (0, analyticsPopover_1.bindChartHover)(analyticsPopover);
        (0, analyticsPopover_1.positionAnalyticsPopover)(analyticsPopover, popover, win.innerWidth, win.innerHeight);
        const open = statsExpanded;
        analyticsPopover.classList.toggle('agy-ds-pop-open', open);
    };
    const render = (stats, background = false) => {
        if (stopped || !stats || stats.success !== true)
            return;
        const show = stats.configured || !!stats.lastRequest || !!stats.balance || !!snapshot;
        if (!show) {
            removeBadge();
            return;
        }
        ensureBadge();
        const now = nowFn();
        if (!firstSeen)
            firstSeen = now;
        latestStats = stats;
        const renderKey = buildRenderKey(now);
        if (background && badge && renderKey === lastRenderKey)
            return;
        renderBadge();
        renderPopover({ background });
        positionBadge();
        lastRenderKey = renderKey;
    };
    /* --------------------------- live delta IPC --------------------------- */
    const getPreloadDeltaBridge = () => {
        const w = win;
        return w.__agyHubPreload && typeof w.__agyHubPreload === 'object' ? w.__agyHubPreload : null;
    };
    const unsubscribeLiveDelta = () => {
        const unsub = deltaUnsubscribe;
        deltaUnsubscribe = null;
        deltaSubscribed = false;
        if (unsub) {
            try {
                unsub();
            }
            catch {
                /* ignore unsubscribe errors */
            }
        }
    };
    const applyLiveDelta = (raw) => {
        if (stopped || !raw || typeof raw !== 'object')
            return;
        const snap = snapshot;
        if (!snap)
            return;
        const revision = typeof raw.revision === 'number' && Number.isFinite(raw.revision) ? raw.revision : null;
        if (revision === null || revision <= lastLiveDeltaRevision)
            return;
        const snapRev = snapshotRevisionOf(snap);
        if (snapRev !== null &&
            typeof raw.snapshotRevision === 'number' &&
            Number.isFinite(raw.snapshotRevision) &&
            raw.snapshotRevision < snapRev) {
            return;
        }
        const now = nowFn();
        const nextSnap = { ...snap };
        const nextState = snap.state ? { ...snap.state } : null;
        const hasVisualFields = raw.visualState !== undefined ||
            raw.phase !== undefined ||
            raw.activeCount !== undefined ||
            raw.anomalyLevel !== undefined ||
            raw.anomalyCount !== undefined ||
            raw.routingLocked !== undefined ||
            raw.hasPendingTodo !== undefined ||
            raw.degradedReason !== undefined ||
            raw.waitingSinceMs !== undefined ||
            raw.settledSeq !== undefined;
        if (hasVisualFields) {
            const fallback = getResolvedVisualState(now) ?? {
                phase: 'idle',
                activeCount: 0,
                anomalyLevel: 0,
                anomalyCount: 0,
                routingLocked: false,
                hasPendingTodo: false,
            };
            let base;
            if (raw.visualState &&
                typeof raw.visualState === 'object' &&
                (0, types_1.isCapsuleVisualPhase)(raw.visualState.phase)) {
                const rv = raw.visualState;
                base = {
                    phase: rv.phase,
                    activeCount: Number.isFinite(Number(rv.activeCount)) ? Math.max(0, Math.floor(Number(rv.activeCount))) : 0,
                    anomalyLevel: Math.min(6, Math.max(0, Number.isFinite(Number(rv.anomalyLevel)) ? Math.floor(Number(rv.anomalyLevel)) : 0)),
                    anomalyCount: Math.max(0, Number.isFinite(Number(rv.anomalyCount)) ? Math.floor(Number(rv.anomalyCount)) : 0),
                    routingLocked: Boolean(rv.routingLocked),
                    hasPendingTodo: Boolean(rv.hasPendingTodo),
                };
                if (rv.degradedReason !== undefined)
                    base.degradedReason = rv.degradedReason;
                if (rv.waitingSinceMs !== undefined)
                    base.waitingSinceMs = rv.waitingSinceMs;
                if (rv.settledSeq !== undefined)
                    base.settledSeq = rv.settledSeq;
            }
            else {
                base = { ...fallback };
            }
            if (raw.phase !== undefined)
                base.phase = raw.phase;
            if (raw.activeCount !== undefined)
                base.activeCount = Math.max(0, Math.floor(Number(raw.activeCount) || 0));
            if (raw.anomalyLevel !== undefined)
                base.anomalyLevel = raw.anomalyLevel;
            if (raw.anomalyCount !== undefined)
                base.anomalyCount = Math.max(0, Number(raw.anomalyCount) || 0);
            if (raw.routingLocked !== undefined)
                base.routingLocked = Boolean(raw.routingLocked);
            if (raw.hasPendingTodo !== undefined)
                base.hasPendingTodo = Boolean(raw.hasPendingTodo);
            if (raw.degradedReason !== undefined) {
                if (raw.degradedReason === null)
                    delete base.degradedReason;
                else
                    base.degradedReason = raw.degradedReason;
            }
            if (raw.waitingSinceMs !== undefined) {
                if (raw.waitingSinceMs === null)
                    delete base.waitingSinceMs;
                else
                    base.waitingSinceMs = raw.waitingSinceMs;
            }
            if (raw.settledSeq !== undefined) {
                if (raw.settledSeq > 0)
                    base.settledSeq = raw.settledSeq;
                else
                    delete base.settledSeq;
            }
            const mergedVisual = base;
            nextSnap.visualState = mergedVisual;
            if (nextState && nextState.visualState !== undefined) {
                nextState.visualState = mergedVisual;
            }
        }
        if (raw.tokensPerSec !== undefined)
            nextSnap.tokensPerSec = raw.tokensPerSec;
        if (raw.errorAgentCount !== undefined)
            nextSnap.errorAgentCount = raw.errorAgentCount;
        if (raw.lastSessionTopBurn !== undefined) {
            if (raw.lastSessionTopBurn === null)
                delete nextSnap.lastSessionTopBurn;
            else
                nextSnap.lastSessionTopBurn = { ...raw.lastSessionTopBurn };
        }
        if (raw.providerStats || raw.removedProviders) {
            const nextStats = { ...(snap.providerStats ?? {}) };
            if (raw.providerStats) {
                for (const id in raw.providerStats) {
                    if (!Object.prototype.hasOwnProperty.call(raw.providerStats, id))
                        continue;
                    const ps = raw.providerStats[id];
                    if (ps)
                        nextStats[id] = { ...ps };
                }
            }
            if (raw.removedProviders) {
                for (const id of raw.removedProviders)
                    delete nextStats[id];
            }
            nextSnap.providerStats = nextStats;
        }
        if (raw.activeSubagents !== undefined) {
            nextSnap.activeSubagents = raw.activeSubagents;
        }
        if (raw.tasks !== undefined && nextState) {
            const existingTasks = snap.state?.tasks ?? [];
            const nextTasks = [];
            for (const summary of raw.tasks) {
                if (!summary || !summary.taskId)
                    continue;
                let prevTask = null;
                for (let i = 0; i < existingTasks.length; i++) {
                    const candidate = existingTasks[i];
                    if (candidate && candidate.taskId === summary.taskId) {
                        prevTask = candidate;
                        break;
                    }
                }
                const task = prevTask
                    ? { ...prevTask }
                    : {
                        taskId: summary.taskId,
                        tool: 'offload_fast_task',
                        status: summary.status,
                        startedAt: summary.startedAt ?? '',
                        updatedAt: summary.updatedAt ?? summary.startedAt ?? '',
                        logs: [],
                    };
                task.taskId = summary.taskId;
                if (summary.status !== undefined)
                    task.status = summary.status;
                if (summary.title !== undefined)
                    task.title = summary.title;
                else
                    delete task.title;
                if (summary.tool !== undefined)
                    task.tool = summary.tool;
                if (summary.startedAt !== undefined)
                    task.startedAt = summary.startedAt;
                if (summary.updatedAt !== undefined)
                    task.updatedAt = summary.updatedAt;
                if (summary.provider !== undefined)
                    task.provider = summary.provider;
                else
                    delete task.provider;
                if (summary.model !== undefined)
                    task.model = summary.model;
                else
                    delete task.model;
                if (summary.spent !== undefined)
                    task.spent = summary.spent;
                else
                    delete task.spent;
                if (summary.spentCredits !== undefined)
                    task.spentCredits = summary.spentCredits;
                else
                    delete task.spentCredits;
                if (summary.endedAt !== undefined)
                    task.endedAt = summary.endedAt;
                else
                    delete task.endedAt;
                if (summary.error !== undefined)
                    task.error = summary.error;
                else
                    delete task.error;
                if (summary.totalTokens !== undefined) {
                    const total = Math.max(0, Number(summary.totalTokens) || 0);
                    const prevTokens = task.tokens && typeof task.tokens === 'object' ? task.tokens : null;
                    if (prevTokens) {
                        const input = Math.max(0, Number(prevTokens.input) || 0);
                        const cached = Math.max(0, Number(prevTokens.cached) || 0);
                        const reasoning = Math.max(0, Number(prevTokens.reasoning) || 0);
                        const others = input + cached + reasoning;
                        const output = total >= others ? total - others : 0;
                        task.tokens = { ...prevTokens, input, output };
                    }
                    else {
                        task.tokens = { input: 0, output: total };
                    }
                }
                else {
                    delete task.tokens;
                }
                nextTasks.push(task);
            }
            nextState.tasks = nextTasks;
        }
        if (raw.cooldowns !== undefined && nextState) {
            const nextCooldowns = {};
            if (raw.cooldowns) {
                for (const id in raw.cooldowns) {
                    if (!Object.prototype.hasOwnProperty.call(raw.cooldowns, id))
                        continue;
                    const entry = raw.cooldowns[id];
                    if (entry)
                        nextCooldowns[id] = { ...entry };
                }
            }
            nextState.cooldowns = nextCooldowns;
        }
        const tc = raw.tokenCounters;
        if (tc) {
            const dsStats = snap.deepseekStats && typeof snap.deepseekStats === 'object'
                ? { ...snap.deepseekStats }
                : null;
            let dsStatsChanged = false;
            const statsCopy = latestStats ? { ...latestStats } : null;
            let statsChanged = false;
            let windowStats = snap.windowStats ? { ...snap.windowStats } : null;
            let wsChanged = false;
            if (tc.balanceCny !== undefined) {
                if (nextState) {
                    nextState.deepseek = {
                        ...(nextState.deepseek ?? { selectedModel: '', thinkingLevel: 'off', balanceCny: null }),
                        balanceCny: tc.balanceCny,
                    };
                }
                if (typeof tc.balanceCny === 'number') {
                    const nextTotal = String(tc.balanceCny);
                    if (dsStats) {
                        const prevBal = dsStats.balance && typeof dsStats.balance === 'object' ? dsStats.balance : {};
                        dsStats.balance = { ...prevBal, totalBalance: nextTotal };
                        dsStatsChanged = true;
                    }
                    if (statsCopy) {
                        const prevBal = statsCopy.balance && typeof statsCopy.balance === 'object'
                            ? statsCopy.balance
                            : { isAvailable: true, currency: 'CNY' };
                        statsCopy.balance = { ...prevBal, totalBalance: nextTotal };
                        statsChanged = true;
                    }
                }
                else if (tc.balanceCny === null) {
                    if (dsStats && dsStats.balance && typeof dsStats.balance === 'object') {
                        dsStats.balance = { ...dsStats.balance, isAvailable: false };
                        delete dsStats.balance.totalBalance;
                        delete dsStats.balance.total_balance;
                        delete dsStats.balance.balance;
                        dsStatsChanged = true;
                    }
                    if (statsCopy && statsCopy.balance && typeof statsCopy.balance === 'object') {
                        statsCopy.balance = { ...statsCopy.balance, isAvailable: false };
                        delete statsCopy.balance.totalBalance;
                        delete statsCopy.balance.total_balance;
                        delete statsCopy.balance.balance;
                        statsChanged = true;
                    }
                }
            }
            if (tc.workbuddyCredits !== undefined && nextState) {
                nextState.workbuddy = {
                    ...(nextState.workbuddy ?? {}),
                    officialCredits: tc.workbuddyCredits,
                };
                if (nextState.workbuddySources && nextState.workbuddySources[types_1.WORKBUDDY_SOURCE_CN]) {
                    nextState.workbuddySources = {
                        ...nextState.workbuddySources,
                        [types_1.WORKBUDDY_SOURCE_CN]: {
                            ...nextState.workbuddySources[types_1.WORKBUDDY_SOURCE_CN],
                            officialCredits: tc.workbuddyCredits,
                        },
                    };
                }
            }
            const costFieldsChanged = tc.costCnyToday !== undefined ||
                tc.costUsdToday !== undefined ||
                tc.creditsSpentToday !== undefined ||
                tc.window5hUnitsToday !== undefined;
            const todayCostChanged = tc.todayTokens !== undefined || costFieldsChanged;
            if (todayCostChanged) {
                if (windowStats) {
                    const overall = windowStats.overall ? { ...windowStats.overall } : {};
                    const today = overall.today
                        ? { ...overall.today }
                        : { tokens: 0, spendLabel: '\u2014' };
                    if (tc.todayTokens !== undefined)
                        today.tokens = tc.todayTokens;
                    if (tc.costCnyToday !== undefined)
                        today.costCny = tc.costCnyToday;
                    if (tc.costUsdToday !== undefined)
                        today.costUsd = tc.costUsdToday;
                    if (tc.creditsSpentToday !== undefined)
                        today.creditsSpent = tc.creditsSpentToday;
                    if (tc.window5hUnitsToday !== undefined)
                        today.window5hUnits = tc.window5hUnitsToday;
                    if (costFieldsChanged)
                        today.spendLabel = formatOverallSpendLabelLive(today);
                    overall.today = today;
                    windowStats.overall = overall;
                    wsChanged = true;
                }
                if (tc.todayTokens !== undefined && statsCopy) {
                    const prevToday = statsCopy.today && typeof statsCopy.today === 'object' ? statsCopy.today : {};
                    statsCopy.today = { ...prevToday, totalTokens: tc.todayTokens };
                    statsChanged = true;
                }
            }
            if (tc.sessionTokens !== undefined) {
                if (dsStats) {
                    dsStats.session = { ...(dsStats.session ?? {}), totalTokens: tc.sessionTokens };
                    dsStatsChanged = true;
                }
                if (statsCopy) {
                    statsCopy.session = { ...(statsCopy.session ?? {}), totalTokens: tc.sessionTokens };
                    statsChanged = true;
                }
            }
            if (tc.deepseekTodayTokens !== undefined) {
                if (dsStats) {
                    dsStats.today = { ...(dsStats.today ?? {}), totalTokens: tc.deepseekTodayTokens };
                    dsStatsChanged = true;
                }
                if (statsCopy) {
                    statsCopy.today = { ...(statsCopy.today ?? {}), totalTokens: tc.deepseekTodayTokens };
                    statsChanged = true;
                }
            }
            if (dsStats && dsStatsChanged)
                nextSnap.deepseekStats = dsStats;
            if (windowStats && wsChanged)
                nextSnap.windowStats = windowStats;
            if (statsCopy && statsChanged)
                latestStats = statsCopy;
        }
        if (nextState)
            nextSnap.state = nextState;
        snapshot = nextSnap;
        lastHubStateAt = now;
        lastLiveDeltaRevision = revision;
        liveDeltaApplied++;
        invalidateSnapshotDerivedCaches();
        lastRenderKey = '';
        if (statsFreshFromSnapshotAt > 0)
            statsFreshFromSnapshotAt = now;
        if (!badge) {
            const show = Boolean(snapshot) ||
                Boolean(latestStats && (latestStats.configured || latestStats.lastRequest || latestStats.balance));
            if (show)
                ensureBadge();
        }
        if (badge) {
            syncBadgeDom(now);
            if (popover && popover.classList.contains('agy-ds-pop-open') && popoverRenderedOnce) {
                const sig = computePopoverStructureSig(now);
                if (sig !== lastPopoverStructureSig) {
                    renderPopover({ force: true });
                }
                else {
                    patchOpenPopoverValues(now);
                    if (liveMotionAttachDirty)
                        attachLiveMotionRoots();
                }
            }
            else {
                popoverDirty = true;
            }
        }
    };
    const subscribeLiveDelta = () => {
        if (deltaSubscribed || stopped)
            return;
        const bridge = getPreloadDeltaBridge();
        if (!bridge || typeof bridge.onHubLiveDelta !== 'function')
            return;
        try {
            const unsub = bridge.onHubLiveDelta((delta) => {
                if (!stopped)
                    applyLiveDelta(delta);
            });
            deltaUnsubscribe = typeof unsub === 'function' ? unsub : null;
            deltaSubscribed = true;
        }
        catch {
            deltaSubscribed = false;
            deltaUnsubscribe = null;
        }
    };
    /* ------------------------------ DOM setup ----------------------------- */
    function stopBodyMutationObserver() {
        mutationObserver?.disconnect();
        mutationObserver = null;
        if (observerTimer) {
            clearTimeout(observerTimer);
            observerTimer = undefined;
        }
    }
    // v28 T5: legacy-only body childList observer. Deferred until a
    // non-revisioned snapshot is known so modern push mode never installs it.
    function installBodyMutationObserver() {
        if (!MutationObserverCtor || stopped || revisionedHub || mutationObserver)
            return;
        mutationObserver = new MutationObserverCtor((records) => {
            if (stopped || !badge || revisionedHub)
                return;
            const hudRoots = [badge, popover, analyticsPopover].filter(Boolean);
            const insideHud = (node) => {
                if (!node)
                    return false;
                for (const root of hudRoots) {
                    if (node === root || root.contains(node))
                        return true;
                }
                return false;
            };
            const list = records ?? [];
            // Ignore mutations originating inside HUD-owned nodes (badge/popovers)
            // so HUD self-updates do not loop back into positionBadge().
            if (list.length > 0 && list.every((record) => insideHud(record.target)))
                return;
            if (observerTimer)
                clearTimeout(observerTimer);
            observerTimer = setTimeout(() => {
                observerTimer = undefined;
                if (stopped || !badge || revisionedHub)
                    return;
                positionBadge();
            }, 16);
        });
        mutationObserver.observe(doc.body, { childList: true, subtree: true });
    }
    function removeThemeMediaListener() {
        try {
            if (themeMq && themeMqHandler && typeof themeMq.removeEventListener === 'function') {
                themeMq.removeEventListener('change', themeMqHandler);
            }
        }
        catch {
            /* matchMedia may be unavailable in sandboxed contexts */
        }
        themeMq = null;
        themeMqHandler = null;
    }
    function ensureBadge() {
        if (MutationObserverCtor && !revisionedHub && snapshot !== null) {
            installBodyMutationObserver();
        }
        if (badge && popover)
            return;
        (0, styles_1.ensureHudStyle)(doc);
        const AbortCtor = AbortControllerCtor;
        lifecycleAbort = AbortCtor ? new AbortCtor() : null;
        const signal = lifecycleAbort ? lifecycleAbort.signal : undefined;
        const manualListeners = [];
        const bind = (target, type, listener, options) => {
            if (signal) {
                try {
                    target.addEventListener(type, listener, { ...(options ?? {}), signal });
                    return;
                }
                catch {
                    /* fall back to manual cleanup */
                }
            }
            target.addEventListener(type, listener, options);
            manualListeners.push({ target, type, listener, options });
        };
        badge = doc.createElement('div');
        badge.id = types_1.HUD_BADGE_ID;
        badge.classList.add('agy-ds-wait');
        popover = doc.createElement('div');
        popover.id = types_1.HUD_POPOVER_ID;
        doc.body.append(badge, popover);
        analyticsPopover = doc.createElement('div');
        analyticsPopover.id = analyticsPopover_1.HUD_ANALYTICS_POPOVER_ID;
        analyticsPopover.className = 'agy-hub-analytics-popover';
        doc.body.append(analyticsPopover);
        popoverDirty = true;
        popoverRenderedOnce = false;
        lastPanelHtml = null;
        lastDockHtml = null;
        lastCapsuleLabelHtml = null;
        lastThemeSampleKey = '';
        lastRenderKey = '';
        clearCapsuleCache();
        clearPopoverLeafCaches();
        mountedShell = null;
        lastPopoverStructureSig = '';
        liveMotionAttachDirty = true;
        invalidateSnapshotDerivedCaches();
        if (!liveMotion) {
            try {
                liveMotion = (0, liveMotion_1.createLiveMotion)({ win, doc, now: nowFn });
                liveMotion.setHidden(Boolean(doc.hidden));
                liveMotion.setFocused(windowFocused);
            }
            catch {
                liveMotion = null;
            }
        }
        subscribeLiveDelta();
        // v28 T4: single initial theme sample on mount; renderBadge never samples.
        applyTheme();
        if (MutationObserverCtor) {
            // Theme observer: debounced 250ms with attributeOldValue comparison and
            // connectivity guards; only reacts to real theme attribute changes.
            themeObserver = new MutationObserverCtor((records) => {
                if (stopped || !badge)
                    return;
                const list = records ?? [];
                const interesting = list.some((record) => {
                    const target = record.target;
                    if (!target || !target.isConnected)
                        return false;
                    if (target !== doc.documentElement && target !== doc.body)
                        return false;
                    const attr = record.attributeName;
                    if (!attr)
                        return false;
                    if (attr !== 'class' && attr !== 'style' && attr !== 'data-theme' && attr !== 'data-color-scheme') {
                        return false;
                    }
                    return record.oldValue !== target.getAttribute(attr);
                });
                if (!interesting)
                    return;
                scheduleThemeRefresh();
            });
            const themeAttrOpts = {
                attributes: true,
                attributeFilter: ['class', 'style', 'data-theme', 'data-color-scheme'],
                attributeOldValue: true,
            };
            if (doc.documentElement && doc.documentElement.isConnected) {
                themeObserver.observe(doc.documentElement, themeAttrOpts);
            }
            if (doc.body && doc.body.isConnected) {
                themeObserver.observe(doc.body, themeAttrOpts);
            }
        }
        const openPopover = () => {
            if (!popover || !badge) {
                syncFreeAuthCountdown();
                return;
            }
            (0, styles_1.ensureHudStyle)(doc);
            applyTheme();
            popover.classList.add('agy-ds-pop-open');
            badge.classList.add('agy-ds-open');
            liveMotionAttachDirty = true;
            if (popoverDirty || !popoverRenderedOnce) {
                renderPopover({ force: true });
            }
            else {
                attachLiveMotionRoots();
            }
            positionPopover();
            void loadSubagentConfig();
            void loadWorkbuddySnapshot();
            if (statsExpanded)
                renderAnalyticsWindow();
            // Legacy snapshots keep the 1s open cadence. Revisioned push mode only
            // falls back to a pull when no state has arrived for a full interval.
            const now = nowFn();
            lastLiveRefreshAt = now;
            if (!revisionedHub) {
                void pullHubState(true);
                poll(true);
            }
            else if (now - lastHubStateAt >= MODERN_FALLBACK_OPEN_MS) {
                lastHubStateAt = now;
                void pullHubState(true);
                poll(true);
            }
            syncFreeAuthCountdown();
        };
        const hidePopover = () => {
            hideGroupHoverTip();
            const wasOpen = !!popover?.classList.contains('agy-ds-pop-open');
            badge?.classList.remove('agy-ds-open');
            popover?.classList.remove('agy-ds-pop-open');
            statsExpanded = false;
            wbLoginModalOpen = false;
            taskDetailState = null;
            analyticsPopover?.classList.remove('agy-ds-pop-open');
            if (wasOpen) {
                lastLiveRefreshAt = nowFn();
                liveMotionAttachDirty = true;
                if (popoverRenderedOnce)
                    attachLiveMotionRoots();
            }
            syncFreeAuthCountdown();
        };
        openPopoverImpl = openPopover;
        const dispatchHubControl = (control, value, rawValue, sourceAttr) => {
            closedPopoverRenderBudget++;
            void onHubControl(control, value, rawValue, sourceAttr).finally(() => {
                closedPopoverRenderBudget = Math.max(0, closedPopoverRenderBudget - 1);
            });
        };
        badge.addEventListener('click', (event) => {
            event.stopPropagation();
            if (badge?.classList.contains('agy-ds-open'))
                hidePopover();
            else
                openPopover();
        });
        popover.addEventListener('change', (event) => {
            const target = event.target;
            event.stopPropagation();
            const legacy = target.dataset?.agyDsControl;
            if (legacy) {
                const value = target.value || null;
                if (legacy === 'subagent-model')
                    void setSubagentModel(value);
                else if (legacy === 'subagent-effort')
                    void setEffort('subagent', value);
                else
                    void setEffort('orchestrator', value);
                return;
            }
            const control = target.dataset?.agyHubControl;
            if (!control)
                return;
            dispatchHubControl(control, target.value, target.dataset.agyHubValue, target.dataset?.agyHubSourceId);
        });
        popover.addEventListener('click', (event) => {
            // Duck-type `closest` instead of `instanceof HTMLElement` — the bundle
            // runs in a vm sandbox whose realm differs from the jsdom window realm.
            const raw = event.target;
            if (providerContextMenu &&
                !(raw && typeof raw.closest === 'function' && raw.closest('.agy-hub-context-menu'))) {
                providerContextMenu = null;
                renderPopover();
            }
            const target = raw && typeof raw.closest === 'function' ? raw.closest('[data-agy-hub-control]') : null;
            if (!target || target.tagName === 'SELECT' || target.tagName === 'INPUT')
                return;
            event.stopPropagation();
            const control = target.dataset.agyHubControl;
            const value = target.dataset.agyHubValue ?? '';
            dispatchHubControl(control, value, value, target.dataset?.agyHubSourceId);
        });
        popover.addEventListener('contextmenu', (event) => {
            const raw = event.target;
            const row = raw && typeof raw.closest === 'function'
                ? raw.closest('.agy-hub-prov-row[data-agy-hub-provider-id], .agy-hub-provider-head[data-agy-hub-provider-id]')
                : null;
            if (!row)
                return;
            event.preventDefault();
            event.stopPropagation();
            const ds = row.dataset || {};
            const rect = popover.getBoundingClientRect ? popover.getBoundingClientRect() : null;
            const width = popover.clientWidth || (rect && rect.width) || 360;
            const height = popover.clientHeight || (rect && rect.height) || 600;
            let x = typeof event.clientX === 'number' ? event.clientX : 24;
            let y = typeof event.clientY === 'number' ? event.clientY : 24;
            if (rect && rect.width > 0 && rect.height > 0) {
                x -= rect.left;
                y -= rect.top;
            }
            providerContextMenu = {
                providerId: ds.agyHubProviderId || '',
                source: ds.agyHubSource || 'custom_config',
                label: ds.agyHubProviderLabel || ds.agyHubProviderId || '',
                isCli: ds.agyHubDriver === 'cli_subagent',
                deletable: ds.agyHubDeletable === 'true',
                confirmDelete: false,
                x: Math.max(8, Math.min(x, Math.max(8, width - 220))),
                y: Math.max(8, Math.min(y, Math.max(8, height - 280))),
            };
            renderPopover();
        });
        popover.addEventListener('input', (event) => {
            const raw = event.target;
            if (!raw)
                return;
            if (raw.dataset?.agyHubInput === 'task-message') {
                if (taskDetailState) {
                    taskDetailState = { ...taskDetailState, draft: String(raw.value || '') };
                }
                return;
            }
            if (raw.dataset?.agyHubInput === 'provider-search') {
                providerSearchQuery = String(raw.value || '');
                renderPopover();
                return;
            }
            if (raw.dataset?.agyHubInput === 'provider-group-name') {
                groupDraftName = String(raw.value || '');
                return;
            }
            if (raw.dataset?.agyHubInput === 'group-modal-query') {
                groupModalQuery = String(raw.value || '');
                renderPopover();
                return;
            }
            if (raw.dataset?.agyHubInput === 'group-dispatch-tasks') {
                groupDispatchTasks = String(raw.value || '');
                renderPopover();
                return;
            }
            if (raw.dataset?.agyHubInput !== 'add-provider-model-search')
                return;
            const q = String(raw.value || '').trim().toLowerCase();
            const options = popover.querySelectorAll('.agy-hub-model-option');
            options.forEach((opt) => {
                const mid = (opt.dataset.modelId || '').toLowerCase();
                opt.style.display = !q || mid.includes(q) ? '' : 'none';
            });
        });
        bind(doc, 'click', (event) => {
            if (!providerContextMenu)
                return;
            const raw = event.target;
            if (raw && typeof raw.closest === 'function' && raw.closest('.agy-hub-context-menu'))
                return;
            providerContextMenu = null;
            renderPopover();
        });
        bind(doc, 'keydown', (event) => {
            const key = event.key;
            if (key === 'Escape' || key === 'Esc') {
                if (taskDetailState) {
                    taskDetailState = null;
                    closedPopoverRenderBudget++;
                    renderPopover({ force: true });
                    closedPopoverRenderBudget = Math.max(0, closedPopoverRenderBudget - 1);
                    return;
                }
                if (swarmModalOpen) {
                    swarmModalOpen = false;
                    closedPopoverRenderBudget++;
                    renderPopover();
                    closedPopoverRenderBudget = Math.max(0, closedPopoverRenderBudget - 1);
                    return;
                }
                if (groupModalOpen) {
                    groupModalOpen = false;
                    groupModalQuery = '';
                    groupBatchStatus = '';
                    groupDispatchTasks = '';
                    hideGroupHoverTip();
                    closedPopoverRenderBudget++;
                    renderPopover();
                    closedPopoverRenderBudget = Math.max(0, closedPopoverRenderBudget - 1);
                    return;
                }
                if (!providerContextMenu)
                    return;
                providerContextMenu = null;
                renderPopover();
                return;
            }
            if (key === 'Enter' || key === ' ') {
                const raw = event.target;
                if (raw && typeof raw.closest === 'function') {
                    const row = raw.closest('[data-agy-hub-control="task-open"]');
                    if (row && row === raw) {
                        event.preventDefault();
                        dispatchHubControl('task-open', row.dataset?.agyHubValue ?? '');
                    }
                }
            }
        });
        analyticsPopover.addEventListener('click', (event) => {
            const raw = event.target;
            const target = raw && typeof raw.closest === 'function' ? raw.closest('[data-agy-hub-control]') : null;
            if (!target || target.tagName === 'SELECT' || target.tagName === 'INPUT')
                return;
            event.stopPropagation();
            const control = target.dataset.agyHubControl;
            const value = target.dataset.agyHubValue ?? '';
            dispatchHubControl(control, value, value);
        });
        (0, analyticsPopover_1.bindChartHover)(analyticsPopover);
        // contract_v2 §6 — floating hover tooltip for SVG chart bars.
        const findBar = (event) => {
            const raw = event.target;
            if (!raw || typeof raw.closest !== 'function')
                return null;
            return raw.closest('[data-agy-chart-bar]');
        };
        const hideChartTooltip = () => {
            if (!popover)
                return;
            for (const el of Array.from(popover.querySelectorAll('.agy-hub-chart-tooltip'))) {
                el.classList.remove('agy-hub-tip-visible');
                el.style.left = '';
                el.style.top = '';
            }
        };
        void findBar;
        void hideChartTooltip;
        // REQ-046 — floating full-name tooltip for provider group tiles.
        const onGroupTileHoverIn = (event) => {
            const tile = findGroupHoverTile(event);
            if (!tile)
                return;
            showGroupHoverTip(tile, event);
        };
        const onGroupTileHoverMove = (event) => {
            const tile = findGroupHoverTile(event);
            if (!tile || tile !== groupHoverTipTarget)
                return;
            const tip = groupHoverTip;
            if (!tip || !tip.classList.contains('agy-hub-group-hover-tip--visible'))
                return;
            const pointer = event;
            positionGroupHoverTip(tip, pointer.clientX || 0, pointer.clientY || 0);
        };
        const onGroupTileHoverOut = (event) => {
            const tile = findGroupHoverTile(event);
            if (!tile)
                return;
            const related = event.relatedTarget;
            if (related && tile.contains(related))
                return;
            hideGroupHoverTip();
        };
        bind(popover, 'pointerover', onGroupTileHoverIn);
        bind(popover, 'mouseover', onGroupTileHoverIn);
        bind(popover, 'pointermove', onGroupTileHoverMove);
        bind(popover, 'mousemove', onGroupTileHoverMove);
        bind(popover, 'pointerout', onGroupTileHoverOut);
        bind(popover, 'mouseout', onGroupTileHoverOut);
        bind(popover, 'pointerleave', () => hideGroupHoverTip());
        bind(popover, 'mouseleave', () => hideGroupHoverTip());
        let lastRectKey = '';
        let lastOpacityCheck = 0;
        let lastOpacity = null;
        let observedComposer = null;
        let hadComposer = false;
        bind(doc, 'click', (event) => {
            if (!badge?.classList.contains('agy-ds-open') || !popover)
                return;
            const target = event.target;
            if (badge.contains(target) || popover.contains(target))
                return;
            if (analyticsPopover?.contains(target))
                return;
            hidePopover();
        });
        bind(doc, 'keydown', (event) => {
            if (event.key === 'Escape' && wbLoginModalOpen) {
                wbLoginModalOpen = false;
                closedPopoverRenderBudget++;
                renderPopover();
                closedPopoverRenderBudget = Math.max(0, closedPopoverRenderBudget - 1);
            }
        });
        bind(win, 'resize', () => {
            lastComposerScanAt = 0;
            lastRectKey = '';
            positionBadge();
            if (badge?.classList.contains('agy-ds-open'))
                positionPopover();
            if (statsExpanded)
                (0, analyticsPopover_1.positionAnalyticsPopover)(analyticsPopover, popover, win.innerWidth, win.innerHeight);
        });
        bind(doc, 'scroll', (event) => {
            const target = event.target;
            if (popover && target && popover.contains(target))
                return;
            if (analyticsPopover && target && analyticsPopover.contains(target))
                return;
            positionBadge();
            if (badge?.classList.contains('agy-ds-open'))
                positionPopover();
            if (statsExpanded)
                (0, analyticsPopover_1.positionAnalyticsPopover)(analyticsPopover, popover, win.innerWidth, win.innerHeight);
        }, { capture: true });
        // v28 T4: debounced theme refresh via matchMedia; handler ref kept for cleanup.
        try {
            if (typeof win.matchMedia === 'function') {
                const mq = win.matchMedia('(prefers-color-scheme: dark)');
                if (mq && typeof mq.addEventListener === 'function') {
                    const handler = () => {
                        if (stopped || !badge)
                            return;
                        scheduleThemeRefresh();
                    };
                    themeMq = mq;
                    themeMqHandler = handler;
                    try {
                        if (signal)
                            mq.addEventListener('change', handler, { signal });
                        else
                            mq.addEventListener('change', handler);
                    }
                    catch {
                        mq.addEventListener('change', handler);
                    }
                }
            }
        }
        catch {
            themeMq = null;
            themeMqHandler = null;
        }
        const syncObservedComposer = (composer) => {
            if (observedComposer === composer)
                return;
            if (resizeObserver && observedComposer) {
                try {
                    resizeObserver.unobserve(observedComposer);
                }
                catch {
                    /* observer may already be disconnected */
                }
            }
            observedComposer = composer;
            if (resizeObserver && composer) {
                try {
                    resizeObserver.observe(composer);
                }
                catch {
                    /* best-effort */
                }
            }
        };
        const trackComposer = (forceScan = false) => {
            if (stopped || !badge || doc.hidden || !windowFocused)
                return;
            const now = nowFn();
            const composer = getComposer(now, forceScan);
            if (composer !== observedComposer) {
                syncObservedComposer(composer);
                lastRectKey = '';
                lastOpacity = null;
            }
            if (!composer || !composer.isConnected) {
                // Only hide a composer that was previously tracked; hosts without any
                // composer element must not lose the badge.
                if (hadComposer) {
                    if (badge.style.opacity !== '')
                        badge.style.opacity = '';
                    if (!badge.classList.contains('agy-ds-hidden'))
                        badge.classList.add('agy-ds-hidden');
                    hidePopover();
                }
                return;
            }
            hadComposer = true;
            if (lastOpacity === null || now - lastOpacityCheck >= OPACITY_CHECK_INTERVAL_MS) {
                lastOpacityCheck = now;
                let factor = 1;
                let node = composer;
                for (let depth = 0; node && depth < 8; depth++) {
                    const value = parseFloat(getComputedStyleFn(node).opacity);
                    if (Number.isFinite(value))
                        factor *= value;
                    if (factor < 0.02)
                        break;
                    node = node.parentElement;
                }
                const opacity = Math.max(0, Math.min(1, factor));
                if (lastOpacity === null || Math.abs(opacity - lastOpacity) > 0.001) {
                    lastOpacity = opacity;
                    const hidden = opacity < 0.05;
                    if (badge.classList.contains('agy-ds-hidden') !== hidden) {
                        badge.classList.toggle('agy-ds-hidden', hidden);
                    }
                    if (!hidden) {
                        if (badge.classList.contains('agy-ds-wait'))
                            badge.classList.remove('agy-ds-wait');
                        const nextOpacity = String(opacity);
                        if (badge.style.opacity !== nextOpacity)
                            badge.style.opacity = nextOpacity;
                    }
                }
                if (opacity < 0.05) {
                    hidePopover();
                    return;
                }
            }
            else if (lastOpacity < 0.05) {
                return;
            }
            const rect = composer.getBoundingClientRect();
            const key = `${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)},${Math.round(rect.height)}`;
            if (key !== lastRectKey) {
                lastRectKey = key;
                positionBadge();
                if (badge.classList.contains('agy-ds-open'))
                    positionPopover();
            }
        };
        // Event-driven positioning: ResizeObserver on composer + HUD containers.
        if (ResizeObserverCtor) {
            try {
                resizeObserver = new ResizeObserverCtor(() => {
                    if (stopped || !badge || doc.hidden || !windowFocused)
                        return;
                    lastRectKey = '';
                    trackComposer();
                    if (badge.classList.contains('agy-ds-open'))
                        positionPopover();
                    if (statsExpanded) {
                        (0, analyticsPopover_1.positionAnalyticsPopover)(analyticsPopover, popover, win.innerWidth, win.innerHeight);
                    }
                });
                resizeObserver.observe(badge);
                if (popover)
                    resizeObserver.observe(popover);
                if (analyticsPopover)
                    resizeObserver.observe(analyticsPopover);
                if (cachedComposer && cachedComposer.isConnected)
                    syncObservedComposer(cachedComposer);
            }
            catch {
                resizeObserver = null;
            }
        }
        const startTracker = () => {
            if (stopped || !badge || doc.hidden || !windowFocused)
                return;
            if (trackerTimer)
                return;
            trackerTimer = setInterval(() => {
                if (stopped || !badge || doc.hidden || !windowFocused)
                    return;
                trackComposer();
            }, TRACKER_INTERVAL_MS);
        };
        const stopTracker = () => {
            if (trackerTimer) {
                clearInterval(trackerTimer);
                trackerTimer = undefined;
            }
        };
        const resumeUi = () => {
            if (stopped || !badge)
                return;
            windowFocused = !doc.hidden;
            liveMotion?.setHidden(Boolean(doc.hidden));
            liveMotion?.setFocused(windowFocused);
            if (doc.hidden) {
                stopTracker();
                syncFreeAuthCountdown();
                return;
            }
            lastComposerScanAt = 0;
            cachedComposer = getComposer(nowFn(), true);
            syncObservedComposer(cachedComposer);
            lastRectKey = '';
            lastOpacity = null;
            lastOpacityCheck = 0;
            startTracker();
            positionBadge();
            if (badge.classList.contains('agy-ds-open'))
                positionPopover();
            if (statsExpanded) {
                (0, analyticsPopover_1.positionAnalyticsPopover)(analyticsPopover, popover, win.innerWidth, win.innerHeight);
            }
            if (!revisionedHub) {
                syncFreeAuthCountdown();
                return;
            }
            const now = nowFn();
            if (now - lastResumeRefreshAt < 500)
                return;
            lastResumeRefreshAt = now;
            lastHubStateAt = now;
            void pullHubState(true);
            poll(true);
            syncFreeAuthCountdown();
        };
        bind(win, 'blur', () => {
            windowFocused = false;
            liveMotion?.setFocused(false);
            stopTracker();
            syncFreeAuthCountdown();
        });
        bind(win, 'focus', () => {
            if (stopped || !badge)
                return;
            windowFocused = true;
            liveMotion?.setFocused(true);
            resumeUi();
            syncFreeAuthCountdown();
        });
        bind(doc, 'visibilitychange', () => {
            if (stopped || !badge)
                return;
            if (doc.hidden) {
                windowFocused = false;
                liveMotion?.setHidden(true);
                liveMotion?.setFocused(false);
                stopTracker();
                syncFreeAuthCountdown();
                return;
            }
            windowFocused = true;
            liveMotion?.setHidden(false);
            resumeUi();
            syncFreeAuthCountdown();
        });
        // Manual cleanup fallback for environments without AbortController.
        manualLifecycleCleanup = () => {
            for (const entry of manualListeners) {
                try {
                    entry.target.removeEventListener(entry.type, entry.listener, entry.options);
                }
                catch {
                    /* best-effort */
                }
            }
            manualListeners.length = 0;
        };
        startTracker();
    }
    function removeBadge() {
        clearFreeAuthCountdown();
        openPopoverImpl = null;
        unsubscribeLiveDelta();
        if (liveMotion) {
            lastAnimationFrames = liveMotion.diagnostics.framesRendered;
            try {
                liveMotion.destroy();
            }
            catch {
                /* ignore live-motion destroy errors */
            }
            liveMotion = null;
            lastLiveMotionPausedReason = 'destroyed';
        }
        else if (stopped) {
            lastLiveMotionPausedReason = 'destroyed';
        }
        try {
            lifecycleAbort?.abort();
        }
        catch {
            /* ignore abort errors */
        }
        lifecycleAbort = null;
        if (manualLifecycleCleanup) {
            manualLifecycleCleanup();
            manualLifecycleCleanup = null;
        }
        removeThemeMediaListener();
        stopBodyMutationObserver();
        themeObserver?.disconnect();
        themeObserver = null;
        if (themeTimer) {
            clearTimeout(themeTimer);
            themeTimer = undefined;
        }
        if (trackerTimer) {
            clearInterval(trackerTimer);
            trackerTimer = undefined;
        }
        if (resizeObserver) {
            try {
                resizeObserver.disconnect();
            }
            catch {
                /* ignore */
            }
            resizeObserver = null;
        }
        if (badge)
            badge.remove();
        if (popover)
            popover.remove();
        if (analyticsPopover)
            analyticsPopover.remove();
        removeGroupHoverTip();
        badge = null;
        popover = null;
        analyticsPopover = null;
        popoverDirty = true;
        popoverRenderedOnce = false;
        lastPanelHtml = null;
        lastDockHtml = null;
        lastCapsuleLabelHtml = null;
        lastThemeSampleKey = '';
        lastRenderKey = '';
        clearCapsuleCache();
        clearPopoverLeafCaches();
        mountedShell = null;
        lastPopoverStructureSig = '';
        liveMotionAttachDirty = false;
        closedPopoverRenderBudget = 0;
        invalidateSnapshotDerivedCaches();
        statsFreshFromSnapshotAt = 0;
        cachedComposer = null;
        lastComposerScanAt = Number.NEGATIVE_INFINITY;
        composerLayerCache = null;
        activeCooldownKeyLast = '';
        windowFocused = true;
        lastResumeRefreshAt = 0;
        clearIconCache();
        doc.getElementById('agy-deepseek-hud-style')?.remove();
    }
    /* ------------------------------ ipc bridge ---------------------------- */
    function setEffort(role, effort) {
        if (stopped)
            return Promise.resolve();
        const channel = role === 'subagent' ? 'deepseek:set-subagent-effort' : 'deepseek:set-orchestrator-effort';
        return ipc
            .invoke(channel, effort)
            .then(() => poll())
            .catch(() => undefined);
    }
    function setSubagentModel(name) {
        if (stopped)
            return Promise.resolve();
        return ipc
            .invoke('deepseek:set-subagent-model', name)
            .then(() => {
            configFetchedAt = 0;
            void loadSubagentConfig(true);
            return poll();
        })
            .catch(() => undefined);
    }
    function loadSubagentConfig(force = false) {
        if (stopped)
            return Promise.resolve();
        if (!force && subagentConfig && nowFn() - configFetchedAt < 30000)
            return Promise.resolve();
        return ipc
            .invoke('deepseek:get-subagent-config')
            .then((config) => {
            if (config?.success) {
                subagentConfig = config;
                configFetchedAt = nowFn();
                renderPopover();
            }
        })
            .catch(() => undefined);
    }
    function refresh() {
        if (stopped)
            return Promise.resolve();
        return ipc
            .invoke('deepseek:refresh-balance')
            .then(() => poll())
            .catch(() => undefined);
    }
    function poll(background = false) {
        if (stopped || statsInFlight)
            return;
        if (background && snapshotHasFreshDeepseekStats())
            return;
        statsInFlight = true;
        ipc
            .invoke('deepseek:get-stats')
            .then((stats) => {
            statsInFlight = false;
            if (stopped)
                return;
            render(stats, background);
            const r = stats?.lastRequest;
            if (r) {
                const key = `${r.timestamp}|${r.totalTokens}`;
                if (key !== lastRequestKey) {
                    lastRequestKey = key;
                    if (nowFn() - lastAutoRefresh > 10000) {
                        lastAutoRefresh = nowFn();
                        void refresh();
                    }
                }
            }
        })
            .catch(() => {
            statsInFlight = false;
        });
    }
    /** contract_v2 §6 — fetch analytics for a provider (or `all`) + range. */
    function loadAnalytics(providerId, range) {
        if (stopped)
            return Promise.resolve();
        const seq = ++analyticsRequestSeq;
        analyticsLoading = true;
        renderPopover();
        return ipc
            .invoke((0, types_1.hubIpcChannel)('get-analytics'), providerId, range)
            .then((result) => {
            if (seq !== analyticsRequestSeq)
                return;
            analyticsLoading = false;
            if (result?.success && result.series) {
                analyticsSeries = result.series;
            }
            else {
                analyticsSeries = null;
            }
            renderPopover();
            renderAnalyticsWindow();
        })
            .catch(() => {
            if (seq !== analyticsRequestSeq)
                return;
            analyticsLoading = false;
            analyticsSeries = null;
            renderPopover();
            renderAnalyticsWindow();
        });
    }
    function loadWorkbuddySnapshot(sourceIdOverride, options = {}) {
        if (stopped)
            return Promise.resolve();
        const targetSource = sourceIdOverride ?? activeWorkbuddySourceId();
        const includeSource = wbIncludeSource(targetSource);
        const request = includeSource
            ? ipc.invoke((0, types_1.hubIpcChannel)('workbuddy-snapshot'), { sourceId: targetSource })
            : ipc.invoke((0, types_1.hubIpcChannel)('workbuddy-snapshot'));
        return request
            .then((res) => {
            if (applyWorkbuddyV2Snapshot(targetSource, res)) {
                if (options.render !== false)
                    renderPopover();
            }
        })
            .catch(() => undefined);
    }
    async function launchWorkbuddySourceLogin(sourceId) {
        wbLoginModalOpen = false;
        wbModelDropdownOpen = false;
        wbEditingModelId = null;
        resetWbLoginStatusForSource(sourceId);
        const edition = (0, types_1.editionForHudWorkbuddySource)(sourceId);
        wbLoginPendingEditionBySource = { ...wbLoginPendingEditionBySource, [sourceId]: edition };
        setWbLoginStatusForSource(sourceId, 'Redirecting to web sign-in\u2026', 'pending', 15000);
        const loginRes = (await ipc.invoke((0, types_1.hubIpcChannel)('open-provider-login'), {
            providerId: sourceId,
            sourceId,
            edition,
        }));
        if (loginRes?.loggedIn === true) {
            const resolvedEd = (0, types_1.normalizeWorkbuddyEdition)(loginRes.edition ?? edition);
            const nextPending = { ...wbLoginPendingEditionBySource };
            delete nextPending[sourceId];
            wbLoginPendingEditionBySource = nextPending;
            if (sourceId === types_1.WORKBUDDY_SOURCE_CN)
                wbLoginPendingEdition = null;
            setWbLoginStatusForSource(sourceId, `\u2713 WorkBuddy signed in (${(0, providerCards_1.getWorkbuddyEditionLabel)(resolvedEd)})`, 'success', 8000);
            void pullHubState();
            void loadWorkbuddySnapshot(sourceId);
        }
        else if (loginRes && loginRes.ok === false) {
            setWbLoginStatusForSource(sourceId, loginRes.message || 'WorkBuddy sign-in failed', 'error', 6000);
        }
    }
    function analyticsTarget() {
        return selectedProviderId === 'overview' ? 'all' : selectedProviderId;
    }
    function readPopoverInput(selector) {
        const el = popover?.querySelector(selector);
        return el ? el.value.trim() : '';
    }
    function captureAddProviderDraft() {
        const nameEl = popover?.querySelector('[data-agy-hub-input="add-provider-name"]');
        const baseEl = popover?.querySelector('[data-agy-hub-input="add-provider-base-url"]');
        const modelEl = popover?.querySelector('[data-agy-hub-input="add-provider-default-model"]');
        if (nameEl)
            addProviderDraft = { ...addProviderDraft, name: nameEl.value };
        if (baseEl)
            addProviderDraft = { ...addProviderDraft, baseUrl: baseEl.value };
        if (modelEl)
            addProviderDraft = { ...addProviderDraft, defaultModel: modelEl.value };
        const apiKeyEl = popover?.querySelector('[data-agy-hub-input="add-provider-api-key"]');
        if (apiKeyEl)
            addProviderDraft = { ...addProviderDraft, apiKey: apiKeyEl.value };
    }
    function blurPopoverFocus() {
        const active = doc.activeElement;
        if (active && popover?.contains(active) && typeof active.blur === 'function')
            active.blur();
    }
    async function fetchProviderModelsForCard(pid) {
        providerFetchStatus = { providerId: pid, status: 'loading', message: 'Fetching...' };
        renderPopover();
        try {
            const res = await ipc.invoke((0, types_1.hubIpcChannel)('discover-provider-models'), { providerId: pid });
            const models = res && Array.isArray(res.models) ? res.models : [];
            if (res && res.ok !== false && models.length > 0) {
                const upd = await ipc.invoke((0, types_1.hubIpcChannel)('update-provider-config'), {
                    providerId: pid,
                    models,
                    mergeMode: 'merge_preserve_manual',
                });
                providerFetchStatus = upd && upd.success !== false
                    ? { providerId: pid, status: 'ok', message: `Updated ${models.length} models`, count: models.length }
                    : { providerId: pid, status: 'error', message: (upd && upd.error) || 'Model update failed' };
            }
            else {
                const errMsg = res && res.error && typeof res.error === 'object' ? res.error.message : res && res.error;
                providerFetchStatus = { providerId: pid, status: 'error', message: errMsg || 'No models found' };
            }
        }
        catch (err) {
            providerFetchStatus = { providerId: pid, status: 'error', message: err instanceof Error ? err.message : String(err || 'Fetch failed') };
        }
        renderPopover();
        void pullHubState(true);
    }
    async function refreshProviderPricingForCard(pid) {
        providerPricingStatus = { providerId: pid, status: 'loading', message: 'Refreshing pricing...' };
        renderPopover();
        try {
            const res = await ipc.invoke((0, types_1.hubIpcChannel)('refresh-provider-pricing'), { providerId: pid, force: true });
            if (res && res.ok !== false) {
                providerPricingStatus = {
                    providerId: pid,
                    status: 'ok',
                    message: `Pricing refreshed (${res.updatedModels ?? 0} updated)`,
                    stale: res.stale === true,
                };
            }
            else {
                const errMsg = res && res.error && typeof res.error === 'object' ? res.error.message : res && res.error;
                providerPricingStatus = { providerId: pid, status: 'error', message: errMsg || 'Pricing refresh failed' };
            }
        }
        catch (err) {
            providerPricingStatus = { providerId: pid, status: 'error', message: err instanceof Error ? err.message : String(err || 'Pricing refresh failed') };
        }
        renderPopover();
        void pullHubState(true);
    }
    async function onHubControl(control, value, rawValue, sourceAttr, controlElement) {
        const id = rawValue ?? value;
        const sourceAttrSource = (0, types_1.normalizeHudWorkbuddySourceId)(sourceAttr);
        const wbSourceFor = () => sourceAttrSource ?? activeWorkbuddySourceId();
        const resolveControlEl = () => {
            if (controlElement)
                return controlElement;
            if (!id)
                return null;
            try {
                return popover?.querySelector(`[data-agy-hub-control="${control}"][data-agy-hub-value="${id}"]`) ?? null;
            }
            catch {
                return null;
            }
        };
        const controlAttr = (name) => {
            const raw = resolveControlEl()?.getAttribute(name) ?? '';
            const trimmed = raw.trim();
            return trimmed ? trimmed : undefined;
        };
        const parseCliAccountValue = () => {
            const raw = controlAttr('data-agy-hub-value') ?? id.trim();
            const sep = raw.indexOf('::');
            if (sep <= 0)
                return null;
            const providerId = raw.slice(0, sep).trim();
            const accountKey = raw.slice(sep + 2).trim();
            return providerId && accountKey ? { providerId, accountKey } : null;
        };
        const findCliAccountLabelInput = (inputName, providerId, accountKey) => {
            try {
                if (accountKey === undefined) {
                    const direct = popover?.querySelector(`input[data-agy-hub-input="${inputName}"][data-agy-hub-provider="${providerId}"]`);
                    if (direct)
                        return direct;
                }
            }
            catch {
                /* fall through to attribute scan */
            }
            const inputs = Array.from(popover?.querySelectorAll(`input[data-agy-hub-input="${inputName}"]`) ?? []);
            return (inputs.find((input) => {
                if ((input.getAttribute('data-agy-hub-provider') ?? '') !== providerId)
                    return false;
                if (accountKey === undefined)
                    return true;
                const acct = input.getAttribute('data-agy-account-key') ??
                    input.getAttribute('data-agy-slot-id') ??
                    input.getAttribute('data-agy-hub-value') ??
                    '';
                return acct === accountKey;
            }) ?? null);
        };
        const refreshCliAccountState = async (sourceId) => {
            try {
                await pullHubState(true);
            }
            catch {
                /* state refresh is best-effort */
            }
            if ((0, types_1.isWorkbuddyProviderId)(sourceId ?? '') && (sourceId === 'workbuddy-cn' || sourceId === 'workbuddy-intl')) {
                try {
                    await loadWorkbuddySnapshot(sourceId);
                }
                catch {
                    /* snapshot refresh is best-effort */
                }
            }
            renderPopover();
        };
        try {
            switch (control) {
                case 'wb-source-switch': {
                    const switchedSource = sourceAttrSource ??
                        (0, types_1.normalizeHudWorkbuddySourceId)(value) ??
                        types_1.WORKBUDDY_SOURCE_CN;
                    selectedProviderId = switchedSource;
                    wbLoginModalOpen = false;
                    wbModelDropdownOpen = false;
                    wbEditingModelId = null;
                    blurPopoverFocus();
                    renderPopover();
                    await ipc.invoke((0, types_1.hubIpcChannel)('set-workbuddy'), { sourceId: switchedSource });
                    void loadWorkbuddySnapshot(switchedSource);
                    void pullHubState();
                    renderPopover();
                    return;
                }
                case 'swarm-toggle': {
                    const sid = activeSessionId || 'default';
                    const map = snapshot?.state?.sessionSettings;
                    const cur = map?.[sid]?.swarmEnabled === true;
                    try {
                        const res = (await ipc.invoke((0, types_1.hubIpcChannel)('swarm-action'), 'set-enabled', {
                            sessionId: sid,
                            enabled: !cur,
                        }));
                        if (res?.snapshot) {
                            applySnapshot(res.snapshot, false);
                        }
                        else {
                            void pullHubState(false);
                        }
                    }
                    catch {
                        /* ignore */
                    }
                    renderPopover({ force: true });
                    return;
                }
                case 'swarm-exclusive-write': {
                    const sid = activeSessionId || 'default';
                    const map = snapshot?.state?.sessionSettings;
                    const cur = typeof map?.[sid]?.swarmExclusiveWrite === 'boolean' ? map[sid].swarmExclusiveWrite : true;
                    try {
                        const res = (await ipc.invoke((0, types_1.hubIpcChannel)('swarm-action'), 'set-policy', {
                            sessionId: sid,
                            exclusiveWrite: !cur,
                        }));
                        if (res?.snapshot)
                            applySnapshot(res.snapshot, false);
                        else
                            void pullHubState(false);
                    }
                    catch {
                        /* ignore */
                    }
                    renderPopover({ force: true });
                    return;
                }
                case 'swarm-allow-spawn': {
                    const sid = activeSessionId || 'default';
                    const map = snapshot?.state?.sessionSettings;
                    const cur = map?.[sid]?.swarmAllowWorkerSpawn === true;
                    try {
                        const res = (await ipc.invoke((0, types_1.hubIpcChannel)('swarm-action'), 'set-policy', {
                            sessionId: sid,
                            allowWorkerSpawn: !cur,
                        }));
                        if (res?.snapshot)
                            applySnapshot(res.snapshot, false);
                        else
                            void pullHubState(false);
                    }
                    catch {
                        /* ignore */
                    }
                    renderPopover({ force: true });
                    return;
                }
                case 'swarm-modal-open': {
                    swarmModalOpen = true;
                    renderPopover({ force: true });
                    return;
                }
                case 'swarm-modal-close': {
                    swarmModalOpen = false;
                    renderPopover({ force: true });
                    return;
                }
                case 'swarm-stop-run': {
                    const runId = value.trim();
                    if (runId) {
                        try {
                            const res = (await ipc.invoke((0, types_1.hubIpcChannel)('swarm-action'), 'stop-run', {
                                runId,
                                reason: 'hud_stopped',
                            }));
                            if (res?.snapshot)
                                applySnapshot(res.snapshot, false);
                            else
                                void pullHubState(false);
                        }
                        catch {
                            /* ignore */
                        }
                    }
                    renderPopover({ force: true });
                    return;
                }
                case 'toggle-group-select': {
                    if (groupModalOpen) {
                        groupModalOpen = false;
                        groupSelectedIds = [];
                        groupModalQuery = '';
                        groupBatchStatus = '';
                        groupDispatchTasks = '';
                        hideGroupHoverTip();
                        renderPopover();
                        return;
                    }
                    groupModalOpen = true;
                    groupModalQuery = '';
                    groupBatchStatus = '';
                    groupDispatchTasks = '';
                    groupDraftName = groupDraftName || 'free-pool';
                    groupSelectedIds = (0, overviewPanel_1.computeDefaultGroupSelection)(snapshot, snapshot?.providers || [], selectedProviderId);
                    renderPopover();
                    return;
                }
                case 'close-group-modal': {
                    groupModalOpen = false;
                    groupModalQuery = '';
                    groupBatchStatus = '';
                    groupDispatchTasks = '';
                    hideGroupHoverTip();
                    renderPopover();
                    return;
                }
                case 'toggle-group-member': {
                    const pid = String(id || '').trim();
                    if (!pid)
                        return;
                    groupSelectedIds = groupSelectedIds.includes(pid)
                        ? groupSelectedIds.filter((x) => x !== pid)
                        : Array.from(new Set([...groupSelectedIds, pid]));
                    groupBatchStatus = '';
                    renderPopover();
                    return;
                }
                case 'select-all-group-members': {
                    groupSelectedIds = (0, overviewPanel_1.computeAllGroupProviderIds)(snapshot, snapshot?.providers || [], selectedProviderId);
                    groupBatchStatus = '';
                    renderPopover();
                    return;
                }
                case 'select-none-group-members': {
                    groupSelectedIds = [];
                    groupBatchStatus = '';
                    renderPopover();
                    return;
                }
                case 'probe-selected-group-members': {
                    const ids = Array.from(new Set(groupSelectedIds));
                    if (ids.length === 0)
                        return;
                    groupBatchStatus = `Checking ${ids.length}\u2026`;
                    renderPopover();
                    try {
                        const res = await ipc.invoke((0, types_1.hubIpcChannel)('set-provider-priority'), {
                            groupAction: 'probe',
                            providerIds: ids,
                        });
                        if (res && (res.ok === false || res.success === false)) {
                            groupBatchStatus = `Check failed: ${res.error || 'unknown error'}`;
                            renderPopover();
                            return;
                        }
                        const list = Array.isArray(res?.results) ? res.results : [];
                        const ok = list.filter((r) => r.ok === true).length;
                        const failed = list
                            .filter((r) => r.ok !== true)
                            .map((r) => `${r.providerId}: ${r.error || 'failed'}`);
                        groupBatchStatus =
                            failed.length === 0
                                ? `${ok}/${list.length} healthy`
                                : `${ok}/${list.length} healthy \u00b7 Failed: ${failed.slice(0, 3).join('; ')}`;
                    }
                    catch (err) {
                        groupBatchStatus = `Check failed: ${err instanceof Error ? err.message : 'unknown error'}`;
                    }
                    renderPopover();
                    return;
                }
                case 'enable-selected-providers':
                case 'disable-selected-providers': {
                    const ids = Array.from(new Set(groupSelectedIds));
                    if (ids.length === 0)
                        return;
                    const targetDisabled = control === 'disable-selected-providers';
                    const failures = [];
                    let okCount = 0;
                    for (const pid of ids) {
                        try {
                            const res = await ipc.invoke((0, types_1.hubIpcChannel)('set-provider-disabled'), pid, targetDisabled, effectiveScopeSessionId());
                            if (res && res.success === false)
                                failures.push(pid);
                            else
                                okCount += 1;
                        }
                        catch {
                            failures.push(pid);
                        }
                    }
                    const verb = targetDisabled ? 'Disabled' : 'Enabled';
                    groupBatchStatus =
                        failures.length === 0
                            ? `${verb} ${okCount}/${ids.length}`
                            : `${verb} ${okCount}/${ids.length} \u00b7 Failed: ${failures.slice(0, 3).join(', ')}`;
                    void pullHubState(true);
                    renderPopover();
                    return;
                }
                case 'open-free-key-url': {
                    const bpId = String(value || '').trim();
                    if (bpId) {
                        try {
                            await ipc.invoke((0, types_1.hubIpcChannel)('open-provider-login'), bpId);
                        }
                        catch {
                            /* best-effort */
                        }
                    }
                    return;
                }
                case 'auto-onboard-free': {
                    const textarea = popover?.querySelector('[data-agy-hub-input="free-batch-keys"]');
                    const rawText = (textarea?.value || '').trim();
                    freeBatchStatus = 'Auto-onboarding providers...';
                    renderPopover();
                    try {
                        const res = await ipc.invoke((0, types_1.hubIpcChannel)('add-provider'), {
                            autoOnboardFreeProviders: true,
                            ...(rawText ? { input: rawText } : {}),
                            addToGroup: true,
                        });
                        if (res?.snapshot) {
                            snapshot = res.snapshot;
                            invalidateSnapshotDerivedCaches();
                        }
                        const summary = res?.summary;
                        if (summary && typeof summary === 'object') {
                            const parts = [];
                            if (Number(summary.enrolled) > 0)
                                parts.push(`${Number(summary.enrolled)} added`);
                            if (Number(summary.updated) > 0)
                                parts.push(`${Number(summary.updated)} updated`);
                            if (Number(summary.verifiedExisting) > 0)
                                parts.push(`${Number(summary.verifiedExisting)} verified`);
                            if (Number(summary.authStarted) > 0)
                                parts.push(`${Number(summary.authStarted)} sign-in started`);
                            if (Number(summary.needsAuth) > 0)
                                parts.push(`${Number(summary.needsAuth)} need sign-in`);
                            if (Number(summary.needsAccountId) > 0)
                                parts.push(`${Number(summary.needsAccountId)} need account ID`);
                            if (Number(summary.failed) > 0)
                                parts.push(`${Number(summary.failed)} failed`);
                            freeBatchStatus = parts.length > 0 ? parts.join(', ') : 'All free providers checked';
                        }
                        else {
                            freeBatchStatus = res?.ok === false
                                ? `Auto-onboard failed${typeof res?.error === 'string' ? `: ${res.error}` : ''}`
                                : 'Auto-onboard complete';
                        }
                        const enrolledN = summary && typeof summary === 'object'
                            ? Number(summary.enrolled || 0) + Number(summary.updated || 0)
                            : 0;
                        if (enrolledN > 0 && textarea)
                            textarea.value = '';
                    }
                    catch (err) {
                        freeBatchStatus = `Auto-onboard failed: ${err instanceof Error ? err.message : 'unknown error'}`;
                    }
                    void pullHubState(true);
                    renderPopover();
                    return;
                }
                case 'batch-import-free-keys': {
                    const textarea = popover?.querySelector('[data-agy-hub-input="free-batch-keys"]');
                    const rawText = textarea?.value || '';
                    const parsed = (0, overviewPanel_1.parseHudFreeBatchKeys)(rawText);
                    if (parsed.items.length === 0) {
                        freeBatchStatus = parsed.unmatched.length > 0
                            ? `Unrecognized: ${parsed.unmatched.slice(0, 3).join(', ')}`
                            : 'Paste at least one provider=API_KEY line';
                        renderPopover();
                        return;
                    }
                    freeBatchStatus = `Importing ${parsed.items.length}...`;
                    renderPopover();
                    try {
                        const res = await ipc.invoke((0, types_1.hubIpcChannel)('add-provider'), {
                            batchFreeImport: true,
                            items: parsed.items,
                            addToFreePool: true,
                        });
                        if (res?.snapshot) {
                            snapshot = res.snapshot;
                            invalidateSnapshotDerivedCaches();
                        }
                        const addedN = Array.isArray(res?.importedIds) ? res.importedIds.length : 0;
                        const updN = Array.isArray(res?.updatedIds) ? res.updatedIds.length : 0;
                        const failN = Array.isArray(res?.failed) ? res.failed.length : 0;
                        const unmNote = parsed.unmatched.length > 0 ? ` · skipped ${parsed.unmatched.length}` : '';
                        freeBatchStatus = `Added ${addedN}, updated ${updN}${failN > 0 ? `, failed ${failN}` : ''}${unmNote} (in free-pool)`;
                        if (textarea)
                            textarea.value = '';
                    }
                    catch (err) {
                        freeBatchStatus = `Import failed: ${err instanceof Error ? err.message : 'unknown error'}`;
                    }
                    void pullHubState(true);
                    renderPopover();
                    return;
                }
                case 'start-free-auth': {
                    const providerId = String(value || '').trim();
                    if (!providerId)
                        return;
                    freeAuthDismissedSessionId = null;
                    freeAuthAutoOpenKey = '';
                    try {
                        const res = await ipc.invoke((0, types_1.hubIpcChannel)('open-provider-login'), {
                            providerId,
                            mode: 'free_auth',
                            action: 'start',
                        });
                        if (res && res.session && snapshot) {
                            snapshot = { ...snapshot, freeAuthSession: res.session };
                            invalidateSnapshotDerivedCaches();
                        }
                    }
                    catch {
                        /* best-effort; never log secret material */
                    }
                    void pullHubState(true);
                    renderPopover({ force: true });
                    syncFreeAuthCountdown();
                    maybeAutoOpenFreeAuth();
                    return;
                }
                case 'reopen-free-auth': {
                    const session = snapshot?.freeAuthSession;
                    if (!session)
                        return;
                    try {
                        await ipc.invoke((0, types_1.hubIpcChannel)('open-provider-login'), {
                            providerId: session.providerId,
                            sessionId: session.sessionId,
                            mode: 'free_auth',
                            action: 'reopen',
                        });
                    }
                    catch {
                        /* best-effort */
                    }
                    return;
                }
                case 'paste-free-auth-key': {
                    try {
                        const nav = win.navigator;
                        const clipboard = nav?.clipboard;
                        const readText = clipboard?.readText;
                        if (typeof readText === 'function') {
                            const text = await readText.call(clipboard);
                            const trimmed = typeof text === 'string' ? text.trim() : '';
                            if (trimmed) {
                                const input = popover?.querySelector('[data-agy-hub-input="free-auth-key"]');
                                if (input) {
                                    input.value = trimmed;
                                    try {
                                        input.focus();
                                    }
                                    catch {
                                        /* ignore focus errors */
                                    }
                                }
                            }
                        }
                    }
                    catch {
                        /* clipboard unavailable or permission denied */
                    }
                    return;
                }
                case 'submit-free-auth': {
                    const session = snapshot?.freeAuthSession;
                    if (!session)
                        return;
                    const modalRoot = popover?.querySelector('[data-agy-free-auth-modal="open"]');
                    const options = modalRoot?.querySelector('.agy-hub-wb-modal-options');
                    const showError = (msg) => {
                        if (!options)
                            return;
                        let errorEl = options.querySelector('[data-agy-free-auth-error="true"]');
                        if (!errorEl) {
                            errorEl = options.ownerDocument.createElement('div');
                            errorEl.setAttribute('data-agy-free-auth-error', 'true');
                            options.appendChild(errorEl);
                        }
                        errorEl.textContent = msg;
                    };
                    const clearError = () => {
                        options?.querySelector('[data-agy-free-auth-error="true"]')?.remove();
                    };
                    const focusInput = (input) => {
                        try {
                            input?.focus();
                        }
                        catch {
                            /* ignore focus errors */
                        }
                    };
                    const keyInput = popover?.querySelector('[data-agy-hub-input="free-auth-key"]');
                    const apiKey = (keyInput?.value || '').trim();
                    if (!apiKey) {
                        showError('API key is required.');
                        keyInput?.setAttribute('aria-invalid', 'true');
                        focusInput(keyInput);
                        return;
                    }
                    const extraFields = Array.isArray(session.extraFields) ? session.extraFields : [];
                    let accountInput = null;
                    let accountId = '';
                    for (const field of extraFields) {
                        const input = popover?.querySelector(`[data-agy-hub-input="free-auth-extra-${field.key}"]`) ?? null;
                        const value = (input?.value || '').trim();
                        let invalid = !value;
                        if (!invalid && field.pattern) {
                            try {
                                invalid = !new RegExp(field.pattern).test(value);
                            }
                            catch {
                                invalid = true;
                            }
                        }
                        if (invalid) {
                            showError(field.key === 'accountId'
                                ? 'Enter a valid 32-character hexadecimal Cloudflare Account ID.'
                                : `Invalid ${field.label || field.key}.`);
                            input?.setAttribute('aria-invalid', 'true');
                            focusInput(input);
                            return;
                        }
                        if (field.key === 'accountId') {
                            accountInput = input;
                            accountId = value;
                        }
                    }
                    clearError();
                    if (keyInput)
                        keyInput.removeAttribute('aria-invalid');
                    for (const field of extraFields) {
                        popover
                            ?.querySelector(`[data-agy-hub-input="free-auth-extra-${field.key}"]`)
                            ?.removeAttribute('aria-invalid');
                    }
                    const statusSpan = modalRoot?.querySelector('[data-agy-free-auth-status="true"] span');
                    const prevStatus = statusSpan?.textContent;
                    if (statusSpan)
                        statusSpan.textContent = 'Verifying key…';
                    const submitBtn = modalRoot?.querySelector('[data-agy-hub-control="submit-free-auth"]');
                    const prevBtn = submitBtn?.textContent;
                    if (submitBtn) {
                        submitBtn.disabled = true;
                        submitBtn.textContent = 'Verifying…';
                    }
                    const restoreFeedback = () => {
                        if (submitBtn) {
                            submitBtn.disabled = false;
                            submitBtn.textContent = prevBtn ?? null;
                        }
                        if (statusSpan)
                            statusSpan.textContent = prevStatus ?? null;
                    };
                    let verified = false;
                    try {
                        const res = await ipc.invoke((0, types_1.hubIpcChannel)('open-provider-login'), {
                            providerId: session.providerId,
                            sessionId: session.sessionId,
                            mode: 'free_auth',
                            action: 'submit',
                            apiKey,
                            ...(accountId ? { accountId } : {}),
                        });
                        if (res && res.ok !== false && res.session) {
                            verified = true;
                            if (snapshot) {
                                snapshot = { ...snapshot, freeAuthSession: res.session };
                                invalidateSnapshotDerivedCaches();
                            }
                        }
                    }
                    catch {
                        /* never surface or log secret-bearing errors */
                    }
                    if (!verified) {
                        restoreFeedback();
                        showError('Verification failed. Check the API key and Account ID and try again.');
                        return;
                    }
                    restoreFeedback();
                    if (keyInput)
                        keyInput.value = '';
                    if (accountInput)
                        accountInput.value = '';
                    void pullHubState(true);
                    renderPopover({ force: true });
                    syncFreeAuthCountdown();
                    return;
                }
                case 'cancel-free-auth': {
                    const session = snapshot?.freeAuthSession;
                    if (!session)
                        return;
                    try {
                        const res = await ipc.invoke((0, types_1.hubIpcChannel)('open-provider-login'), {
                            providerId: session.providerId,
                            sessionId: session.sessionId,
                            mode: 'free_auth',
                            action: 'cancel',
                        });
                        if (res && res.session && snapshot) {
                            snapshot = { ...snapshot, freeAuthSession: res.session };
                            invalidateSnapshotDerivedCaches();
                        }
                    }
                    catch {
                        /* best-effort */
                    }
                    void pullHubState(true);
                    renderPopover({ force: true });
                    syncFreeAuthCountdown();
                    return;
                }
                case 'close-free-auth': {
                    freeAuthDismissedSessionId = snapshot?.freeAuthSession?.sessionId || '__closed__';
                    renderPopover({ force: true });
                    syncFreeAuthCountdown();
                    return;
                }
                case 'pick-free-blueprint': {
                    const bp = overviewPanel_1.HUD_FREE_BLUEPRINTS.find((b) => b.id === value);
                    if (!bp)
                        return;
                    const existing = snapshot?.providers?.find((p) => p.id === bp.id);
                    if (existing) {
                        selectedProviderId = existing.id;
                        renderPopover();
                        return;
                    }
                    addProviderOpen = true;
                    addProviderKind = 'api';
                    addProviderApiFormat = bp.apiFormat || 'openai';
                    addProviderDraft = {
                        name: bp.label,
                        baseUrl: bp.baseUrl,
                        defaultModel: bp.defaultModel,
                        apiKey: '',
                    };
                    addProviderDiscoveredModels = bp.defaultModel
                        ? [{ id: bp.defaultModel, context_window: 131072, is_free: true }]
                        : [];
                    addProviderSelectedModels = bp.defaultModel ? [bp.defaultModel] : [];
                    addProviderFetchError = '';
                    renderPopover();
                    return;
                }
                case 'save-provider-group': {
                    if (groupSelectedIds.length === 0)
                        return;
                    const nameInput = popover?.querySelector('[data-agy-hub-input="provider-group-name"]');
                    const name = (nameInput?.value || groupDraftName || 'free-pool').trim();
                    const id = name.toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 64) || 'free-pool';
                    try {
                        const res = await ipc.invoke((0, types_1.hubIpcChannel)('set-provider-priority'), {
                            groupAction: 'upsert',
                            id,
                            name,
                            providerIds: Array.from(new Set(groupSelectedIds)),
                        });
                        if (res && (res.ok === false || res.success === false)) {
                            groupBatchStatus = `Save failed: ${res.error || 'unknown error'}`;
                            renderPopover();
                            return;
                        }
                        if (res?.state && snapshot) {
                            snapshot = { ...snapshot, state: res.state };
                            invalidateSnapshotDerivedCaches();
                        }
                        groupModalOpen = false;
                        groupSelectedIds = [];
                        groupModalQuery = '';
                        groupBatchStatus = '';
                        void pullHubState(false);
                        renderPopover();
                        return;
                    }
                    catch (err) {
                        groupBatchStatus = `Save failed: ${err instanceof Error ? err.message : 'unknown error'}`;
                        renderPopover();
                        return;
                    }
                }
                case 'delete-provider-group': {
                    const gid = String(value || '').trim();
                    if (gid) {
                        try {
                            const res = await ipc.invoke((0, types_1.hubIpcChannel)('set-provider-priority'), {
                                groupAction: 'delete',
                                id: gid,
                            });
                            if (res?.state && snapshot) {
                                snapshot = { ...snapshot, state: res.state };
                                invalidateSnapshotDerivedCaches();
                            }
                            delete groupProbeStatus[gid];
                        }
                        catch {
                            /* best-effort */
                        }
                    }
                    void pullHubState(false);
                    renderPopover();
                    return;
                }
                case 'probe-provider-group': {
                    const gid = String(value || '').trim();
                    if (!gid)
                        return;
                    groupProbeStatus = { ...groupProbeStatus, [gid]: 'Checking...' };
                    renderPopover();
                    try {
                        const res = await ipc.invoke((0, types_1.hubIpcChannel)('set-provider-priority'), {
                            groupAction: 'probe',
                            id: gid,
                        });
                        const list = Array.isArray(res?.results) ? res.results : [];
                        const ok = list.filter((r) => r.ok === true).length;
                        const failed = list.filter((r) => r.ok !== true).map((r) => `${r.providerId}: ${r.error || 'failed'}`);
                        groupProbeStatus = {
                            ...groupProbeStatus,
                            [gid]: failed.length === 0
                                ? `${ok}/${list.length} healthy`
                                : `${ok}/${list.length} healthy · Failed: ${failed.slice(0, 3).join('; ')}`,
                        };
                    }
                    catch (err) {
                        groupProbeStatus = {
                            ...groupProbeStatus,
                            [gid]: `Probe failed: ${err instanceof Error ? err.message : 'unknown error'}`,
                        };
                    }
                    renderPopover();
                    return;
                }
                case 'group-sync-eligible': {
                    const rawGid = String(value || groupDraftName || 'free-pool').trim() || 'free-pool';
                    const gid = rawGid.toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 64) || 'free-pool';
                    groupBatchStatus = `Syncing eligible providers for "${gid}"\u2026`;
                    renderPopover();
                    try {
                        const res = await ipc.invoke((0, types_1.hubIpcChannel)('set-provider-priority'), {
                            groupAction: 'sync_eligible',
                            groupId: gid,
                        });
                        if (res && (res.ok === false || res.success === false)) {
                            groupBatchStatus = `Sync failed: ${res.message || res.error || 'unknown error'}`;
                            renderPopover();
                            return;
                        }
                        const added = Array.isArray(res?.added)
                            ? res.added.filter((x) => typeof x === 'string')
                            : [];
                        const skipped = Array.isArray(res?.skipped) ? res.skipped : [];
                        if (added.length > 0) {
                            groupSelectedIds = Array.from(new Set([...groupSelectedIds, ...added]));
                        }
                        groupBatchStatus =
                            added.length > 0
                                ? `Added ${added.length} eligible: ${added.join(', ')}${skipped.length > 0 ? ` (${skipped.length} skipped)` : ''}`
                                : `No new eligible providers${skipped.length > 0 ? ` (${skipped.length} skipped)` : ''}`;
                    }
                    catch (err) {
                        groupBatchStatus = `Sync failed: ${err instanceof Error ? err.message : 'unknown error'}`;
                    }
                    void pullHubState(true);
                    renderPopover();
                    return;
                }
                case 'group-dispatch-start': {
                    const rawGid = String(value || groupDraftName || 'free-pool').trim() || 'free-pool';
                    const gid = rawGid.toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 64) || 'free-pool';
                    const textarea = popover?.querySelector('[data-role="group-dispatch-tasks"], [data-agy-hub-input="group-dispatch-tasks"]');
                    groupDispatchTasks = String(textarea ? textarea.value : groupDispatchTasks || '');
                    const tasks = groupDispatchTasks
                        .split(/\r?\n/)
                        .map((line) => line.trim())
                        .filter((line) => line.length > 0);
                    if (tasks.length === 0) {
                        groupBatchStatus = 'Enter at least one task (one per line)';
                        renderPopover();
                        return;
                    }
                    groupBatchStatus = `Dispatching ${tasks.length} task(s) in "${gid}"\u2026`;
                    renderPopover();
                    try {
                        const sid = effectiveScopeSessionId();
                        const res = await ipc.invoke((0, types_1.hubIpcChannel)('set-provider-priority'), {
                            groupAction: 'dispatch',
                            groupId: gid,
                            tasks,
                            ...(sid ? { sessionId: sid } : {}),
                        });
                        if (res && (res.ok === false || res.success === false)) {
                            const skippedOnError = Array.isArray(res?.skippedProviders) ? res.skippedProviders : [];
                            const skipNote = skippedOnError.length > 0
                                ? ` \u00b7 skipped: ${skippedOnError
                                    .slice(0, 4)
                                    .map((s) => `${s.id}(${s.reason})`)
                                    .join(', ')}`
                                : '';
                            groupBatchStatus = `Dispatch failed: ${res.message || res.error || 'unknown error'}${skipNote}`;
                            renderPopover();
                            return;
                        }
                        const accepted = Number(res?.acceptedTasks) || tasks.length;
                        const eligible = Array.isArray(res?.eligibleProviders) ? res.eligibleProviders : [];
                        const skipped = Array.isArray(res?.skippedProviders) ? res.skippedProviders : [];
                        groupBatchStatus = `Dispatched ${accepted} task(s) across ${eligible.length} provider(s) \u00b7 job ${String(res?.jobId || '')}${skipped.length > 0 ? ` \u00b7 skipped ${skipped.length}` : ''}`;
                    }
                    catch (err) {
                        groupBatchStatus = `Dispatch failed: ${err instanceof Error ? err.message : 'unknown error'}`;
                    }
                    void pullHubState(true);
                    renderPopover();
                    return;
                }
                case 'group-dispatch-cancel': {
                    const jobId = String(value ||
                        popover?.querySelector('[data-action="group-dispatch-cancel"]')?.dataset?.agyGroupJobId ||
                        '').trim();
                    if (!jobId)
                        return;
                    groupBatchStatus = `Cancelling job ${jobId}\u2026`;
                    renderPopover();
                    try {
                        const res = await ipc.invoke((0, types_1.hubIpcChannel)('set-provider-priority'), {
                            groupAction: 'cancel_job',
                            jobId,
                        });
                        if (res && (res.ok === false || res.success === false)) {
                            groupBatchStatus = `Cancel failed: ${res.message || res.error || 'unknown error'}`;
                            renderPopover();
                            return;
                        }
                        groupBatchStatus = `Cancelled job ${jobId}`;
                    }
                    catch (err) {
                        groupBatchStatus = `Cancel failed: ${err instanceof Error ? err.message : 'unknown error'}`;
                    }
                    void pullHubState(true);
                    renderPopover();
                    return;
                }
                case 'close-connection-check': {
                    connectionCheckModal = null;
                    renderPopover();
                    return;
                }
                case 'check-all-connections': {
                    if (connectionCheckBusy)
                        return;
                    const allProviders = Array.isArray(snapshot?.providers) ? snapshot.providers : [];
                    connectionCheckBusy = true;
                    renderPopover();
                    const failures = [];
                    let okCount = 0;
                    let total = allProviders.length;
                    try {
                        const res = await ipc.invoke((0, types_1.hubIpcChannel)('refresh-quota'), { checkAllConnections: true });
                        const results = Array.isArray(res?.results) ? res.results : null;
                        if (results) {
                            total = results.length;
                            for (const item of results) {
                                if (item && item.ok === true) {
                                    okCount += 1;
                                }
                                else if (item) {
                                    failures.push({
                                        providerId: String(item.providerId || ''),
                                        label: String(item.label || item.providerId || 'Unknown'),
                                        reason: String(item.reason || 'Connection check failed'),
                                    });
                                }
                            }
                        }
                        else {
                            failures.push({
                                providerId: 'hub',
                                label: 'Subject Harness',
                                reason: String(res?.error || 'Connection probe returned no results'),
                            });
                        }
                    }
                    catch (err) {
                        failures.push({
                            providerId: 'hub',
                            label: 'Subject Harness',
                            reason: err instanceof Error ? err.message : 'Connection check failed',
                        });
                    }
                    finally {
                        connectionCheckBusy = false;
                        connectionCheckModal = {
                            open: true,
                            total,
                            okCount,
                            failures,
                        };
                        renderPopover();
                    }
                    return;
                }
                case 'toggle-session-scope': {
                    const nextMode = value === 'global' ? 'global' : value === 'session' ? 'session' : hudScopeMode === 'session' ? 'global' : 'session';
                    hudScopeMode = nextMode;
                    lowPrivacyStatus = '';
                    await pullHubState(false);
                    renderPopover();
                    return;
                }
                case 'reset-session-scope': {
                    if (activeSessionId) {
                        await ipc.invoke((0, types_1.hubIpcChannel)('set-architecture'), {
                            sessionId: activeSessionId,
                            clearSessionOverride: true,
                        });
                    }
                    break;
                }
                case 'toggle-solo': {
                    const currentMode = effectiveArchitectureMode();
                    if (currentMode === 'solo') {
                        await ipc.invoke((0, types_1.hubIpcChannel)('set-architecture'), withSessionScope({ restorePrevious: true }));
                    }
                    else {
                        await ipc.invoke((0, types_1.hubIpcChannel)('set-architecture'), withSessionScope({ mode: 'solo' }));
                    }
                    break;
                }
                case 'architecture-mode': {
                    const mode = String(value ?? '').trim().toLowerCase();
                    if (!['solo', 'auto', 'demiurge', 'orchestrator', 'boss', 'custom'].includes(mode))
                        break;
                    await ipc.invoke((0, types_1.hubIpcChannel)('set-architecture'), withSessionScope({ mode }));
                    break;
                }
                case 'advisor-write-edits': {
                    if (value !== 'true' && value !== 'false')
                        break;
                    await ipc.invoke((0, types_1.hubIpcChannel)('advisor-control'), {
                        action: 'write-edits',
                        allowWriteEdits: value === 'true',
                    });
                    break;
                }
                case 'advisor-poll-once': {
                    await ipc.invoke((0, types_1.hubIpcChannel)('advisor-control'), withSessionScope({ action: 'poll-once' }));
                    break;
                }
                case 'advisor-emergency-stop': {
                    await ipc.invoke((0, types_1.hubIpcChannel)('advisor-control'), { action: 'emergency-stop', reason: 'HUD emergency stop' });
                    break;
                }
                case 'advisor-enable': {
                    await ipc.invoke((0, types_1.hubIpcChannel)('advisor-control'), { action: 'enable' });
                    break;
                }
                case 'advisor-confirm-directive': {
                    if (!value)
                        break;
                    await ipc.invoke((0, types_1.hubIpcChannel)('advisor-control'), {
                        action: 'confirm-directive',
                        directiveId: value,
                    });
                    break;
                }
                case 'advisor-reject-directive': {
                    if (!value)
                        break;
                    await ipc.invoke((0, types_1.hubIpcChannel)('advisor-control'), {
                        action: 'reject-directive',
                        directiveId: value,
                    });
                    break;
                }
                case 'toggle-strict-restrictions': {
                    if (value !== 'true' && value !== 'false')
                        break;
                    await ipc.invoke((0, types_1.hubIpcChannel)('set-architecture'), withSessionScope({ strictRestrictions: value === 'true' }));
                    break;
                }
                case 'toggle-web-access': {
                    if (value !== 'true' && value !== 'false')
                        break;
                    await ipc.invoke((0, types_1.hubIpcChannel)('set-web-access'), { enabled: value === 'true' });
                    break;
                }
                case 'auto-tune-mode': {
                    if (value !== 'off' && value !== 'approve' && value !== 'auto_safe')
                        break;
                    await ipc.invoke((0, types_1.hubIpcChannel)('auto-tune'), { action: 'set-mode', mode: value });
                    break;
                }
                case 'auto-tune-apply': {
                    if (!value)
                        break;
                    await ipc.invoke((0, types_1.hubIpcChannel)('auto-tune'), { action: 'apply-proposal', proposalId: value });
                    break;
                }
                case 'auto-tune-reject': {
                    if (!value)
                        break;
                    await ipc.invoke((0, types_1.hubIpcChannel)('auto-tune'), { action: 'reject-proposal', proposalId: value });
                    break;
                }
                case 'auto-tune-rollback': {
                    await ipc.invoke((0, types_1.hubIpcChannel)('auto-tune'), {
                        action: 'rollback',
                        ...(value ? { snapshotId: value } : {}),
                    });
                    break;
                }
                case 'open-browser-login': {
                    await ipc.invoke((0, types_1.hubIpcChannel)('open-browser-login'), {});
                    break;
                }
                case 'auto-level': {
                    if (!effectiveScopeSessionId() || (value !== 'light' && value !== 'project'))
                        break;
                    await ipc.invoke((0, types_1.hubIpcChannel)('set-architecture'), withSessionScope({ autoLevel: value }));
                    break;
                }
                case 'arch-custom-save': {
                    const readField = (name) => {
                        const el = popover?.querySelector(`[data-agy-hub-input="${name}"]`);
                        return el ? el.value : '';
                    };
                    const readCheck = (name) => {
                        const el = popover?.querySelector(`[data-agy-hub-input="${name}"]`);
                        return el ? el.checked === true : false;
                    };
                    const turnsRaw = readField('arch-max-turns').trim();
                    const turns = turnsRaw ? Number(turnsRaw) : NaN;
                    const tiersRaw = readField('arch-allowed-tiers').trim();
                    const allowedTiers = tiersRaw
                        ? tiersRaw
                            .split(',')
                            .map((entry) => entry.trim())
                            .filter(Boolean)
                        : [];
                    const customRule = {
                        version: 1,
                        allowSubagents: readCheck('arch-allow-subagents'),
                        allowDagOrchestrator: readCheck('arch-allow-dag'),
                        blindMainAgent: readCheck('arch-blind-main'),
                        maxSubagentTurns: Number.isFinite(turns) && turns > 0 ? turns : null,
                        allowedTiers,
                        customPromptSnippet: readField('arch-prompt-snippet'),
                    };
                    await ipc.invoke((0, types_1.hubIpcChannel)('set-architecture'), withSessionScope({ mode: 'custom', customRule }));
                    break;
                }
                case 'peer-review-toggle': {
                    const archMode = effectiveArchitectureMode();
                    if (archMode === 'solo')
                        break;
                    const currentEnabled = snapshot?.state?.peerReview?.enabled === true;
                    const nextEnabled = value === '1' ? true : value === '0' ? false : !currentEnabled;
                    await ipc.invoke((0, types_1.hubIpcChannel)('set-peer-review'), { enabled: nextEnabled });
                    break;
                }
                case 'routing':
                case 'routing-mode': {
                    const currentTarget = String(snapshot?.state?.routing?.lockedTarget ?? '').trim();
                    const normalizedTarget = currentTarget.toLowerCase().replace(/^tier:/, '');
                    const currentIsTier = normalizedTarget === 'free_first' ||
                        normalizedTarget === 'cheap_workhorse' ||
                        normalizedTarget === 'workbuddy_cli';
                    const currentIsSpecificTarget = Boolean(currentTarget) && normalizedTarget !== 'auto' && !currentIsTier;
                    let patch;
                    if (value === 'auto') {
                        patch = { allowAgentPickEngine: true, lockedTarget: 'auto' };
                    }
                    else if (currentIsSpecificTarget) {
                        patch = { allowAgentPickEngine: false, lockedTarget: currentTarget };
                    }
                    else if (currentIsTier) {
                        patch = {
                            allowAgentPickEngine: false,
                            lockedTarget: currentTarget.toLowerCase().replace(/^tier:/, '') === 'free_first' ? 'free_first' : 'cheap_workhorse',
                        };
                    }
                    else {
                        patch = { allowAgentPickEngine: false, lockedTarget: 'free_first' };
                    }
                    await ipc.invoke((0, types_1.hubIpcChannel)('set-routing'), withSessionScope(patch));
                    break;
                }
                case 'routing-unlock': {
                    await ipc.invoke((0, types_1.hubIpcChannel)('set-routing'), withSessionScope({ allowAgentPickEngine: true, lockedTarget: 'auto' }));
                    break;
                }
                case 'tier': {
                    const normalizedTier = String(value ?? '').trim().toLowerCase().replace(/^tier:/, '');
                    const lockedTarget = normalizedTier === 'free_first'
                        ? 'free_first'
                        : normalizedTier === 'cheap_workhorse' || normalizedTier === 'workbuddy_cli'
                            ? 'cheap_workhorse'
                            : null;
                    if (!lockedTarget)
                        break;
                    await ipc.invoke((0, types_1.hubIpcChannel)('set-routing'), withSessionScope({ allowAgentPickEngine: false, lockedTarget }));
                    break;
                }
                case 'capsule-metric': {
                    const metric = String(value ?? '').trim().toLowerCase();
                    if (metric !== 'auto' &&
                        metric !== 'rate' &&
                        metric !== 'quota' &&
                        metric !== 'today_tokens' &&
                        metric !== 'today_cost' &&
                        metric !== 'checkin') {
                        break;
                    }
                    await ipc.invoke((0, types_1.hubIpcChannel)('set-capsule-metric'), metric);
                    break;
                }
                case 'local-model-idle-toggle': {
                    const currentEnabled = snapshot?.state?.localModelLifecycle?.enabled !== false;
                    const nextEnabled = value === '1' ? true : value === '0' ? false : !currentEnabled;
                    await ipc.invoke((0, types_1.hubIpcChannel)('set-local-model-idle'), { enabled: nextEnabled });
                    break;
                }
                case 'local-model-idle-timeout': {
                    const minutes = Number(value);
                    if (!Number.isFinite(minutes) || minutes < 0)
                        break;
                    if (minutes === 0) {
                        await ipc.invoke((0, types_1.hubIpcChannel)('set-local-model-idle'), { enabled: false });
                    }
                    else {
                        await ipc.invoke((0, types_1.hubIpcChannel)('set-local-model-idle'), { enabled: true, idleTimeoutMinutes: minutes });
                    }
                    break;
                }
                case 'local-model-unload': {
                    await ipc.invoke((0, types_1.hubIpcChannel)('unload-local-model'), {});
                    break;
                }
                case 'cli-idle-toggle': {
                    const currentEnabled = snapshot?.state?.localModelLifecycle?.cliEnabled !== false;
                    const nextEnabled = value === '1' ? true : value === '0' ? false : !currentEnabled;
                    await ipc.invoke((0, types_1.hubIpcChannel)('set-local-model-idle'), { cliEnabled: nextEnabled });
                    break;
                }
                case 'cli-idle-timeout': {
                    const minutes = Number(value);
                    if (!Number.isFinite(minutes) || minutes < 0)
                        break;
                    if (minutes === 0) {
                        await ipc.invoke((0, types_1.hubIpcChannel)('set-local-model-idle'), { cliEnabled: false });
                    }
                    else {
                        await ipc.invoke((0, types_1.hubIpcChannel)('set-local-model-idle'), { cliEnabled: true, cliIdleTimeoutMinutes: minutes });
                    }
                    break;
                }
                case 'ide-idle-toggle': {
                    const currentEnabled = snapshot?.state?.localModelLifecycle?.ideEnabled !== false;
                    const nextEnabled = value === '1' ? true : value === '0' ? false : !currentEnabled;
                    await ipc.invoke((0, types_1.hubIpcChannel)('set-local-model-idle'), { ideEnabled: nextEnabled });
                    break;
                }
                case 'ide-idle-timeout': {
                    const minutes = Number(value);
                    if (!Number.isFinite(minutes) || minutes < 0)
                        break;
                    if (minutes === 0) {
                        await ipc.invoke((0, types_1.hubIpcChannel)('set-local-model-idle'), { ideEnabled: false });
                    }
                    else {
                        await ipc.invoke((0, types_1.hubIpcChannel)('set-local-model-idle'), { ideEnabled: true, ideIdleTimeoutMinutes: minutes });
                    }
                    break;
                }
                case 'toggle-add-provider': {
                    addProviderOpen = !addProviderOpen;
                    providerContextMenu = null;
                    if (addProviderOpen) {
                        addProviderDraft = {};
                        addProviderKind = 'api';
                        addProviderApiFormat = 'auto';
                        addProviderDiscoveredModels = [];
                        addProviderSelectedModels = [];
                        addProviderFetching = false;
                        addProviderFetchError = '';
                    }
                    blurPopoverFocus();
                    renderPopover();
                    return;
                }
                case 'open-priority-modal': {
                    priorityModalOpen = true;
                    blurPopoverFocus();
                    renderPopover();
                    return;
                }
                case 'priority-modal-close': {
                    priorityModalOpen = false;
                    blurPopoverFocus();
                    renderPopover();
                    return;
                }
                case 'priority-toggle': {
                    const currentEnabled = snapshot?.state?.providerPriority?.enabled === true;
                    const order = getMergedPriorityOrder();
                    const res = await ipc.invoke((0, types_1.hubIpcChannel)('set-provider-priority'), withSessionScope({
                        enabled: !currentEnabled,
                        order,
                    }));
                    if (res?.state && snapshot) {
                        snapshot = { ...snapshot, state: res.state };
                        invalidateSnapshotDerivedCaches();
                    }
                    blurPopoverFocus();
                    renderPopover();
                    return;
                }
                case 'priority-move-up':
                case 'priority-move-down': {
                    const currentEnabled = snapshot?.state?.providerPriority?.enabled === true;
                    const order = getMergedPriorityOrder();
                    const idx = order.indexOf(value);
                    const swapIdx = control === 'priority-move-up' ? idx - 1 : idx + 1;
                    if (idx >= 0 && swapIdx >= 0 && swapIdx < order.length) {
                        const nextOrder = [...order];
                        [nextOrder[idx], nextOrder[swapIdx]] = [nextOrder[swapIdx], nextOrder[idx]];
                        const res = await ipc.invoke((0, types_1.hubIpcChannel)('set-provider-priority'), withSessionScope({
                            enabled: currentEnabled,
                            order: nextOrder,
                        }));
                        if (res?.state && snapshot) {
                            snapshot = { ...snapshot, state: res.state };
                            invalidateSnapshotDerivedCaches();
                        }
                        blurPopoverFocus();
                        renderPopover();
                    }
                    return;
                }
                case 'add-provider-kind': {
                    captureAddProviderDraft();
                    addProviderKind = value === 'local' ? 'local' : value === 'ide' ? 'ide' : 'api';
                    addProviderFetchError = '';
                    blurPopoverFocus();
                    renderPopover();
                    return;
                }
                case 'add-provider-api-format': {
                    captureAddProviderDraft();
                    addProviderApiFormat = value || 'auto';
                    blurPopoverFocus();
                    renderPopover();
                    return;
                }
                case 'add-provider-toggle-model': {
                    captureAddProviderDraft();
                    const mid = value;
                    if (!mid)
                        return;
                    const set = new Set(addProviderSelectedModels);
                    if (set.has(mid))
                        set.delete(mid);
                    else
                        set.add(mid);
                    addProviderSelectedModels = Array.from(set);
                    if (addProviderSelectedModels.length > 0 &&
                        (!addProviderDraft.defaultModel || !addProviderSelectedModels.includes(addProviderDraft.defaultModel))) {
                        addProviderDraft = { ...addProviderDraft, defaultModel: addProviderSelectedModels[0] };
                    }
                    blurPopoverFocus();
                    renderPopover();
                    return;
                }
                case 'add-provider-fetch-models': {
                    captureAddProviderDraft();
                    if (addProviderKind === 'ide') {
                        addProviderFetchError = 'IDE workers connect via local MCP/CDP and do not expose an HTTP model list';
                        blurPopoverFocus();
                        renderPopover();
                        return;
                    }
                    const baseUrl = readPopoverInput('[data-agy-hub-input="add-provider-base-url"]');
                    const apiKey = readPopoverInput('[data-agy-hub-input="add-provider-api-key"]');
                    const name = readPopoverInput('[data-agy-hub-input="add-provider-name"]');
                    if (!baseUrl) {
                        addProviderFetchError = 'Base URL is required';
                        renderPopover();
                        return;
                    }
                    addProviderFetching = true;
                    addProviderFetchError = '';
                    blurPopoverFocus();
                    renderPopover();
                    try {
                        const res = await ipc.invoke((0, types_1.hubIpcChannel)('discover-provider-models'), {
                            baseUrl,
                            apiFormat: addProviderApiFormat || 'auto',
                            ...(addProviderKind === 'api' && apiKey ? { apiKey } : {}),
                            kind: addProviderKind,
                            ...(addProviderKind === 'local' ? { allowLan: true } : {}),
                            ...(name ? { providerHint: name } : {}),
                        });
                        addProviderFetching = false;
                        if (res && res.ok !== false && Array.isArray(res.models) && res.models.length > 0) {
                            addProviderDiscoveredModels = res.models;
                            const valid = new Set(res.models.map((m) => m.id));
                            const kept = addProviderSelectedModels.filter((mid) => valid.has(mid));
                            if (kept.length === 0) {
                                const firstId = res.models[0].id;
                                kept.push(firstId);
                                if (!addProviderDraft.defaultModel)
                                    addProviderDraft = { ...addProviderDraft, defaultModel: firstId };
                            }
                            addProviderSelectedModels = kept;
                        }
                        else {
                            addProviderDiscoveredModels = [];
                            const errMsg = res && res.error && typeof res.error === 'object' ? res.error.message : res && res.error;
                            addProviderFetchError = errMsg || 'No models found';
                        }
                    }
                    catch (err) {
                        addProviderFetching = false;
                        addProviderFetchError = err instanceof Error ? err.message : String(err || 'Failed to fetch models');
                    }
                    renderPopover();
                    return;
                }
                case 'add-provider-submit': {
                    const label = readPopoverInput('[data-agy-hub-input="add-provider-name"]');
                    const baseUrl = readPopoverInput('[data-agy-hub-input="add-provider-base-url"]');
                    const apiKey = readPopoverInput('[data-agy-hub-input="add-provider-api-key"]');
                    const defaultModel = readPopoverInput('[data-agy-hub-input="add-provider-default-model"]');
                    const models = addProviderDiscoveredModels
                        .filter((m) => addProviderSelectedModels.includes(m.id))
                        .map((m) => ({ ...m }));
                    if (defaultModel && models.length > 0 && !models.some((m) => m.id === defaultModel)) {
                        models.unshift({ id: defaultModel, context_window: 32768 });
                    }
                    if (!label || (addProviderKind !== 'ide' && !baseUrl))
                        return;
                    const payload = {
                        label,
                        kind: addProviderKind,
                        ...(addProviderKind !== 'ide' && baseUrl ? { baseUrl } : {}),
                        ...(addProviderKind === 'api' && apiKey ? { apiKey } : {}),
                        ...(addProviderKind === 'ide' ? { ideType: 'trae' } : {}),
                        ...(defaultModel ? { defaultModel } : {}),
                        ...(addProviderKind !== 'ide' && addProviderApiFormat && addProviderApiFormat !== 'auto'
                            ? { apiFormat: addProviderApiFormat }
                            : {}),
                        ...(addProviderKind !== 'ide' && models.length > 0 ? { models } : {}),
                    };
                    const res = await ipc.invoke((0, types_1.hubIpcChannel)('add-provider'), payload);
                    if (!res || res.success !== false) {
                        addProviderOpen = false;
                        addProviderDraft = {};
                        addProviderKind = 'api';
                        addProviderApiFormat = 'auto';
                        addProviderDiscoveredModels = [];
                        addProviderSelectedModels = [];
                        addProviderFetching = false;
                        addProviderFetchError = '';
                    }
                    blurPopoverFocus();
                    break;
                }
                case 'set-provider-billing': {
                    const targetProviderId = String(id || '').trim();
                    const billingTag = String(value || 'unknown').trim();
                    if (!targetProviderId)
                        break;
                    const billingRes = await ipc.invoke((0, types_1.hubIpcChannel)('update-provider-config'), targetProviderId, {
                        billing: { userBillingTag: billingTag },
                    });
                    if (billingRes && billingRes.success !== false) {
                        if (billingRes.snapshot)
                            applySnapshot(billingRes.snapshot);
                        else
                            void pullHubState(true);
                        renderPopover();
                    }
                    break;
                }
                case 'save-provider-config': {
                    const apiKeyEl = popover?.querySelector('[data-agy-hub-input="provider-api-key"]');
                    const apiKeyLabelEl = popover?.querySelector('[data-agy-hub-input="provider-api-key-label"]');
                    const apiKey = apiKeyEl ? apiKeyEl.value.trim() : '';
                    const apiKeyLabel = apiKeyLabelEl ? apiKeyLabelEl.value.trim() : '';
                    const baseUrlEl = popover?.querySelector('[data-agy-hub-input="provider-base-url"]');
                    const baseUrl = baseUrlEl ? baseUrlEl.value.trim() : '';
                    const originalBaseUrl = baseUrlEl ? (baseUrlEl.dataset.agyOriginalBaseUrl || '').trim() : '';
                    const patch = {};
                    if (apiKey) {
                        patch.addApiKey = { ...(apiKeyLabel ? { label: apiKeyLabel } : {}), apiKey };
                    }
                    if (baseUrl && baseUrl !== originalBaseUrl)
                        patch.baseUrl = baseUrl;
                    if (Object.keys(patch).length === 0) {
                        if (!baseUrl)
                            return;
                        patch.baseUrl = baseUrl;
                    }
                    const saveRes = await ipc.invoke((0, types_1.hubIpcChannel)('update-provider-config'), id, patch);
                    if (saveRes && saveRes.success !== false) {
                        if (apiKeyEl)
                            apiKeyEl.value = '';
                        if (apiKeyLabelEl)
                            apiKeyLabelEl.value = '';
                        if (saveRes.snapshot)
                            applySnapshot(saveRes.snapshot);
                        else
                            void pullHubState(true);
                        renderPopover();
                    }
                    // Match the old full-panel re-render: clear the secret field and
                    // restore the base URL input to the value currently configured.
                    if (apiKeyEl)
                        apiKeyEl.value = '';
                    if (baseUrlEl)
                        baseUrlEl.value = originalBaseUrl;
                    blurPopoverFocus();
                    break;
                }
                case 'pin': {
                    const current = snapshot?.state.ui?.pinnedSlots ?? [];
                    let next;
                    const pinFamily = (0, types_1.hudDualRegionFamilyOf)(id);
                    if ((0, types_1.isWorkbuddyProviderId)(id) || (0, types_1.isHudWorkbuddyAlias)(id)) {
                        const hasPinnedWorkbuddy = current.some((slot) => (0, types_1.isHudWorkbuddyAlias)(slot));
                        if (hasPinnedWorkbuddy) {
                            next = current.filter((slot) => !(0, types_1.isHudWorkbuddyAlias)(slot));
                        }
                        else {
                            const canonicalSource = activeWorkbuddySourceId();
                            next = current.includes(canonicalSource)
                                ? current
                                : [...current, canonicalSource].slice(-sourceDock_1.MAX_DOCK_PRESETS);
                        }
                    }
                    else if (pinFamily) {
                        const hasPinnedFamily = current.some((slot) => (0, types_1.hudDualRegionFamilyOf)(slot) === pinFamily);
                        if (hasPinnedFamily) {
                            next = current.filter((slot) => (0, types_1.hudDualRegionFamilyOf)(slot) !== pinFamily);
                        }
                        else {
                            const targetId = (0, types_1.hudDualRegionFamilyOf)(selectedProviderId) === pinFamily ? selectedProviderId : id;
                            next = current.includes(targetId)
                                ? current
                                : [...current, targetId].slice(-sourceDock_1.MAX_DOCK_PRESETS);
                        }
                    }
                    else {
                        next = current.includes(id)
                            ? current.filter((x) => x !== id)
                            : [...current, id].slice(-sourceDock_1.MAX_DOCK_PRESETS);
                    }
                    await ipc.invoke((0, types_1.hubIpcChannel)('set-pinned-slots'), next);
                    break;
                }
                case 'select-provider':
                case 'select-provider-menu': {
                    selectedProviderId = id;
                    if (!(0, types_1.isWorkbuddyProviderId)(id))
                        wbLoginModalOpen = false;
                    if (id === 'overview' || statsExpanded) {
                        void loadAnalytics(id === 'overview' ? 'all' : id, analyticsRange);
                    }
                    if ((0, types_1.isWorkbuddyProviderId)(id)) {
                        wbLoginModalOpen = false;
                        wbModelDropdownOpen = false;
                        wbEditingModelId = null;
                        void loadWorkbuddySnapshot(activeWorkbuddySourceId());
                    }
                    renderPopover();
                    renderAnalyticsWindow();
                    return;
                }
                case 'ack-provider-alerts': {
                    const res = (await ipc.invoke((0, types_1.hubIpcChannel)('ack-provider-alerts')));
                    if (res?.snapshot)
                        snapshot = res.snapshot;
                    renderBadge();
                    renderPopover();
                    return;
                }
                case 'open-unavail-provider': {
                    const res = (await ipc.invoke((0, types_1.hubIpcChannel)('ack-provider-alerts'), [id]));
                    if (res?.snapshot)
                        snapshot = res.snapshot;
                    selectedProviderId = id;
                    renderBadge();
                    renderPopover();
                    return;
                }
                case 'recheck-provider': {
                    const res = (await ipc.invoke((0, types_1.hubIpcChannel)('recheck-provider'), id));
                    if (res?.snapshot)
                        snapshot = res.snapshot;
                    renderBadge();
                    renderPopover();
                    return;
                }
                case 'refresh-hub': {
                    await Promise.allSettled([ipc.invoke((0, types_1.hubIpcChannel)('refresh-quota')), ipc.invoke('deepseek:refresh-balance')]);
                    break;
                }
                case 'toggle-stats': {
                    statsExpanded = !statsExpanded;
                    if (statsExpanded) {
                        void loadAnalytics(analyticsTarget(), analyticsRange);
                    }
                    renderPopover();
                    renderAnalyticsWindow();
                    return;
                }
                case 'metric-range': {
                    const next = value === 'yesterday' || value === '7d' || value === '30d' ? value : 'today';
                    metricRange = next;
                    blurPopoverFocus();
                    renderPopover();
                    return;
                }
                case 'close-analytics': {
                    statsExpanded = false;
                    renderPopover();
                    renderAnalyticsWindow();
                    return;
                }
                case 'analytics-range': {
                    analyticsRange = value;
                    void loadAnalytics(analyticsTarget(), analyticsRange);
                    renderAnalyticsWindow();
                    return;
                }
                case 'analytics-metric': {
                    analyticsMetric = value;
                    renderPopover();
                    renderAnalyticsWindow();
                    return;
                }
                case 'provider-model':
                    await ipc.invoke((0, types_1.hubIpcChannel)('set-provider-setting'), id, { selectedModel: value || undefined });
                    break;
                case 'provider-model-whitelist-toggle': {
                    const sep = id.indexOf('::');
                    const pid = sep > 0 ? id.slice(0, sep).trim() : '';
                    const modelId = sep > 0 ? id.slice(sep + 2).trim() : '';
                    if (!pid || !modelId)
                        return;
                    const current = Array.isArray(snapshot?.state?.providerSettings?.[pid]?.modelWhitelist)
                        ? [...snapshot.state.providerSettings[pid].modelWhitelist]
                        : [];
                    const lower = modelId.toLowerCase();
                    const exists = current.some((m) => String(m).trim().toLowerCase() === lower);
                    const next = exists
                        ? current.filter((m) => String(m).trim().toLowerCase() !== lower)
                        : [...current, modelId];
                    await ipc.invoke((0, types_1.hubIpcChannel)('set-provider-setting'), pid, { modelWhitelist: next });
                    break;
                }
                case 'provider-model-whitelist-clear': {
                    if (!id)
                        return;
                    await ipc.invoke((0, types_1.hubIpcChannel)('set-provider-setting'), id, { modelWhitelist: [] });
                    break;
                }
                case 'provider-add-api-key': {
                    if (!id)
                        return;
                    const labelInput = popover?.querySelector('[data-agy-hub-input="provider-extra-key-label"]');
                    const keyInput = popover?.querySelector('[data-agy-hub-input="provider-extra-key-value"]');
                    const apiKey = keyInput?.value.trim() || '';
                    const label = labelInput?.value.trim() || undefined;
                    if (!apiKey)
                        return;
                    const res = await ipc.invoke((0, types_1.hubIpcChannel)('update-provider-config'), {
                        providerId: id,
                        addApiKey: { ...(label ? { label } : {}), apiKey },
                    });
                    if (res && res.success !== false) {
                        if (labelInput)
                            labelInput.value = '';
                        if (keyInput)
                            keyInput.value = '';
                        if (res.snapshot)
                            applySnapshot(res.snapshot);
                        else
                            void pullHubState(true);
                        renderPopover();
                    }
                    return;
                }
                case 'provider-toggle-api-key': {
                    const parts = id.split('::');
                    const pid = (parts[0] || '').trim();
                    const slotId = (parts[1] || '').trim();
                    const wasEnabled = parts[2] !== '0';
                    if (!pid || !slotId)
                        return;
                    const res = await ipc.invoke((0, types_1.hubIpcChannel)('update-provider-config'), {
                        providerId: pid,
                        setApiKeyEnabled: { id: slotId, enabled: !wasEnabled },
                    });
                    if (res?.snapshot)
                        applySnapshot(res.snapshot);
                    else
                        void pullHubState(true);
                    renderPopover();
                    return;
                }
                case 'provider-rename-api-key': {
                    const sep = id.indexOf('::');
                    const pid = sep > 0 ? id.slice(0, sep).trim() : '';
                    const slotId = sep > 0 ? id.slice(sep + 2).trim() : '';
                    if (!pid || !slotId)
                        return;
                    const labelInput = popover?.querySelector(`[data-agy-hub-input="provider-slot-label"][data-agy-slot-id="${slotId}"]`);
                    const nextLabel = labelInput?.value.trim() || '';
                    if (!nextLabel)
                        return;
                    const res = await ipc.invoke((0, types_1.hubIpcChannel)('update-provider-config'), {
                        providerId: pid,
                        renameApiKey: { id: slotId, label: nextLabel },
                    });
                    if (res?.snapshot)
                        applySnapshot(res.snapshot);
                    else
                        void pullHubState(true);
                    renderPopover();
                    return;
                }
                case 'provider-remove-api-key': {
                    const sep = id.indexOf('::');
                    const pid = sep > 0 ? id.slice(0, sep).trim() : '';
                    const slotId = sep > 0 ? id.slice(sep + 2).trim() : '';
                    if (!pid || !slotId)
                        return;
                    const res = await ipc.invoke((0, types_1.hubIpcChannel)('update-provider-config'), {
                        providerId: pid,
                        removeApiKeyId: slotId,
                    });
                    if (res?.snapshot)
                        applySnapshot(res.snapshot);
                    else
                        void pullHubState(true);
                    renderPopover();
                    return;
                }
                case 'provider-fetch-models':
                    providerContextMenu = null;
                    await fetchProviderModelsForCard(id);
                    return;
                case 'provider-refresh-pricing':
                    providerContextMenu = null;
                    await refreshProviderPricingForCard(id);
                    return;
                case 'provider-edit-price': {
                    const pid = id;
                    const p = snapshot?.providers?.find((x) => x.id === pid || (0, types_1.hudProviderIdsMatch)(x.id, pid));
                    const settings = snapshot?.state?.providerSettings?.[pid] || {};
                    providerPriceEditOpen = true;
                    providerPriceEditModelId = settings.selectedModel || p?.models?.[0]?.id || '';
                    providerContextMenu = null;
                    blurPopoverFocus();
                    renderPopover();
                    return;
                }
                case 'provider-cancel-price':
                    providerPriceEditOpen = false;
                    providerPriceEditModelId = '';
                    renderPopover();
                    return;
                case 'provider-save-price': {
                    const pid = id;
                    const p = snapshot?.providers?.find((x) => x.id === pid || (0, types_1.hudProviderIdsMatch)(x.id, pid));
                    const models = (p?.models || []).map((m) => ({ ...m }));
                    const targetId = providerPriceEditModelId || snapshot?.state?.providerSettings?.[pid]?.selectedModel || models[0]?.id || '';
                    const numVal = (sel) => {
                        const raw = readPopoverInput(sel);
                        const n = raw === '' ? NaN : Number(raw);
                        return Number.isFinite(n) && n >= 0 ? n : undefined;
                    };
                    const inP = numVal('[data-agy-hub-input="price-edit-in"]');
                    const outP = numVal('[data-agy-hub-input="price-edit-out"]');
                    const cacheP = numVal('[data-agy-hub-input="price-edit-cache"]');
                    const idx = models.findIndex((m) => m.id === targetId);
                    let res = { success: false, error: 'Model not found' };
                    if (idx >= 0) {
                        const next = {
                            ...models[idx],
                            ...(inP !== undefined ? { price_per_1m_in: inP } : {}),
                            ...(outP !== undefined ? { price_per_1m_out: outP } : {}),
                            ...(cacheP !== undefined ? { price_per_1m_cache_read: cacheP } : {}),
                            price_source: 'manual',
                            price_currency: 'USD',
                            is_free: false,
                            price_updated_at: new Date().toISOString(),
                        };
                        delete next.price_raw_in;
                        delete next.price_raw_out;
                        models[idx] = next;
                        res = await ipc.invoke((0, types_1.hubIpcChannel)('update-provider-config'), { providerId: pid, models, mergeMode: 'replace' });
                    }
                    if (res && res.success !== false) {
                        providerPriceEditOpen = false;
                        providerPriceEditModelId = '';
                        providerPricingStatus = { providerId: pid, status: 'ok', message: 'Manual price saved' };
                    }
                    else {
                        providerPricingStatus = { providerId: pid, status: 'error', message: (res && res.error) || 'Save price failed' };
                    }
                    renderPopover();
                    void pullHubState(true);
                    return;
                }
                case 'provider-clear-price': {
                    const pid = id;
                    const p = snapshot?.providers?.find((x) => x.id === pid || (0, types_1.hudProviderIdsMatch)(x.id, pid));
                    const models = (p?.models || []).map((m) => ({ ...m }));
                    const targetId = providerPriceEditModelId || snapshot?.state?.providerSettings?.[pid]?.selectedModel || models[0]?.id || '';
                    const idx = targetId === '' ? 0 : models.findIndex((m) => m.id === targetId);
                    let res = { success: false, error: 'Model not found' };
                    if (idx >= 0 && idx < models.length) {
                        const next = { ...models[idx] };
                        delete next.price_per_1m_in;
                        delete next.price_per_1m_out;
                        delete next.price_per_1m_cache_read;
                        delete next.price_raw_in;
                        delete next.price_raw_out;
                        delete next.price_source;
                        delete next.price_source_url;
                        delete next.price_updated_at;
                        delete next.is_free;
                        models[idx] = next;
                        res = await ipc.invoke((0, types_1.hubIpcChannel)('update-provider-config'), { providerId: pid, models, mergeMode: 'replace' });
                    }
                    if (res && res.success !== false) {
                        providerPriceEditOpen = false;
                        providerPriceEditModelId = '';
                        providerPricingStatus = { providerId: pid, status: 'ok', message: 'Manual price cleared' };
                    }
                    else {
                        providerPricingStatus = { providerId: pid, status: 'error', message: (res && res.error) || 'Clear price failed' };
                    }
                    renderPopover();
                    void pullHubState(true);
                    return;
                }
                case 'provider-thinking':
                    await ipc.invoke((0, types_1.hubIpcChannel)('set-provider-setting'), id, { thinkingLevel: value });
                    break;
                case 'wb-model': {
                    const src = wbSourceFor();
                    await ipc.invoke((0, types_1.hubIpcChannel)('set-workbuddy'), wbIncludeSource(src) ? { selectedModel: value, sourceId: src } : { selectedModel: value });
                    break;
                }
                case 'wb-auto': {
                    const src = wbSourceFor();
                    await ipc.invoke((0, types_1.hubIpcChannel)('set-workbuddy'), wbIncludeSource(src)
                        ? { allowAutoModelSwitch: value === 'true', sourceId: src }
                        : { allowAutoModelSwitch: value === 'true' });
                    break;
                }
                case 'wb-edition': {
                    const src = wbSourceFor();
                    await ipc.invoke((0, types_1.hubIpcChannel)('set-workbuddy'), wbIncludeSource(src)
                        ? { edition: (0, types_1.normalizeWorkbuddyEdition)(value), sourceId: src }
                        : { edition: (0, types_1.normalizeWorkbuddyEdition)(value) });
                    break;
                }
                case 'wb-install-cli':
                    await ipc.invoke((0, types_1.hubIpcChannel)('install-workbuddy-cli'));
                    break;
                case 'wb-scope': {
                    const src = wbSourceFor();
                    await ipc.invoke((0, types_1.hubIpcChannel)('set-workbuddy'), wbIncludeSource(src)
                        ? { autoSwitchScope: value, sourceId: src }
                        : { autoSwitchScope: value });
                    break;
                }
                case 'wb-max-turns': {
                    const parsed = Number(value);
                    if (Number.isFinite(parsed) && parsed >= 1) {
                        const src = wbSourceFor();
                        const maxTurns = Math.min(100, Math.floor(parsed));
                        await ipc.invoke((0, types_1.hubIpcChannel)('set-workbuddy'), wbIncludeSource(src) ? { maxTurns, sourceId: src } : { maxTurns });
                    }
                    break;
                }
                case 'wb-credits': {
                    const parsed = Number(value);
                    if (Number.isFinite(parsed) && parsed >= 0) {
                        const src = wbSourceFor();
                        await ipc.invoke((0, types_1.hubIpcChannel)('set-workbuddy'), wbIncludeSource(src) ? { creditFuseLimit: parsed, sourceId: src } : { creditFuseLimit: parsed });
                    }
                    break;
                }
                case 'wb-reconcile': {
                    const inputEl = popover?.querySelector('[data-agy-hub-input="wb-reconcile-credits"]');
                    const raw = inputEl ? inputEl.value.trim() : value.trim();
                    const parsed = raw !== '' ? Number(raw) : NaN;
                    if (Number.isFinite(parsed) && parsed >= 0) {
                        const src = wbSourceFor();
                        await ipc.invoke((0, types_1.hubIpcChannel)('reconcile-workbuddy-credits'), wbIncludeSource(src) ? { remainingCredits: parsed, sourceId: src } : { remainingCredits: parsed });
                        void loadWorkbuddySnapshot(src);
                    }
                    break;
                }
                case 'wb-picker-toggle': {
                    wbModelDropdownOpen = !wbModelDropdownOpen;
                    wbEditingModelId = null;
                    const src = wbSourceFor();
                    if (wbModelDropdownOpen &&
                        !workbuddySnapshots[src] &&
                        !(src === types_1.WORKBUDDY_SOURCE_CN && workbuddySnapshot)) {
                        void loadWorkbuddySnapshot(src);
                    }
                    renderPopover();
                    return;
                }
                case 'wb-models-refresh': {
                    const src = wbSourceFor();
                    const res = (wbIncludeSource(src)
                        ? await ipc.invoke((0, types_1.hubIpcChannel)('workbuddy-action'), 'models-refresh', { sourceId: src })
                        : await ipc.invoke((0, types_1.hubIpcChannel)('workbuddy-action'), 'models-refresh'));
                    applyWorkbuddyV2Snapshot(src, res);
                    renderPopover();
                    return;
                }
                case 'wb-models-select': {
                    const src = wbSourceFor();
                    const res = (wbIncludeSource(src)
                        ? await ipc.invoke((0, types_1.hubIpcChannel)('workbuddy-action'), 'models-select', {
                            modelId: value,
                            sourceId: src,
                        })
                        : await ipc.invoke((0, types_1.hubIpcChannel)('workbuddy-action'), 'models-select', {
                            modelId: value,
                        }));
                    applyWorkbuddyV2Snapshot(src, res);
                    wbModelDropdownOpen = false;
                    wbEditingModelId = null;
                    break;
                }
                case 'wb-edit-mult': {
                    wbEditingModelId = value;
                    renderPopover();
                    return;
                }
                case 'wb-save-mult': {
                    const inputEl = popover?.querySelector('[data-agy-hub-input="wb-mult-edit"]');
                    const parsed = inputEl ? Number(inputEl.value.trim()) : NaN;
                    if (Number.isFinite(parsed) && parsed >= 0) {
                        const src = wbSourceFor();
                        const payload = wbIncludeSource(src)
                            ? { modelId: id, patch: { multiplier: parsed }, sourceId: src }
                            : { modelId: id, patch: { multiplier: parsed } };
                        const res = (await ipc.invoke((0, types_1.hubIpcChannel)('workbuddy-action'), 'models-override', payload));
                        applyWorkbuddyV2Snapshot(src, res);
                    }
                    wbEditingModelId = null;
                    renderPopover();
                    return;
                }
                case 'wb-checkin-dismiss': {
                    const src = wbSourceFor();
                    const payload = wbIncludeSource(src) ? { source: 'hud', sourceId: src } : { source: 'hud' };
                    const res = (await ipc.invoke((0, types_1.hubIpcChannel)('workbuddy-action'), 'checkin-dismiss-today', payload));
                    applyWorkbuddyV2Snapshot(src, res);
                    renderPopover();
                    return;
                }
                case 'wb-checkin-mark': {
                    // Legacy control kept for safety: maps to the same local dismiss action.
                    const src = wbSourceFor();
                    const payload = wbIncludeSource(src) ? { source: 'hud', sourceId: src } : { source: 'hud' };
                    const res = (await ipc.invoke((0, types_1.hubIpcChannel)('workbuddy-action'), 'checkin-dismiss-today', payload));
                    applyWorkbuddyV2Snapshot(src, res);
                    renderPopover();
                    return;
                }
                case 'provider-checkin':
                case 'provider-checkin-claim': {
                    const providerId = id || value;
                    if (!providerId)
                        return;
                    try {
                        await ipc.invoke((0, types_1.hubIpcChannel)('provider-checkin-action'), 'claim', { providerId });
                        void pullHubState();
                    }
                    catch {
                        /* IPC errors are reflected through hub state */
                    }
                    renderPopover();
                    return;
                }
                case 'provider-import-local': {
                    const providerId = id || value;
                    if (!providerId)
                        return;
                    try {
                        await ipc.invoke((0, types_1.hubIpcChannel)('provider-checkin-action'), 'import-local', { providerId });
                        void pullHubState();
                    }
                    catch {
                        /* best-effort */
                    }
                    renderPopover();
                    return;
                }
                case 'test-provider-connection': {
                    const providerId = id || value || selectedProviderId;
                    if (!providerId)
                        return;
                    const apiKeyEl = popover?.querySelector('[data-agy-hub-input="provider-api-key"]');
                    const baseUrlEl = popover?.querySelector('[data-agy-hub-input="provider-base-url"]');
                    const payload = { providerId };
                    if (apiKeyEl && apiKeyEl.dataset.agyHubProvider === providerId && apiKeyEl.value.trim()) {
                        payload.apiKey = apiKeyEl.value.trim();
                    }
                    if (baseUrlEl && baseUrlEl.dataset.agyHubProvider === providerId && baseUrlEl.value.trim()) {
                        payload.baseUrl = baseUrlEl.value.trim();
                    }
                    providerConnectionTests = {
                        ...providerConnectionTests,
                        [providerId]: { status: 'pending', summary: 'Testing connection…' },
                    };
                    renderPopover();
                    try {
                        const res = (await ipc.invoke((0, types_1.hubIpcChannel)('test-provider-connection'), payload));
                        const ok = Boolean(res && res.ok === true && res.success !== false);
                        providerConnectionTests = {
                            ...providerConnectionTests,
                            [providerId]: {
                                status: ok ? 'ok' : 'error',
                                summary: ok
                                    ? `✓ ${res?.summary || 'Connected'}`
                                    : `✗ ${res?.summary || res?.error || 'Connection failed'}`,
                                ...(res?.details?.warning ? { detail: res.details.warning } : {}),
                            },
                        };
                    }
                    catch (err) {
                        providerConnectionTests = {
                            ...providerConnectionTests,
                            [providerId]: {
                                status: 'error',
                                summary: `✗ ${err instanceof Error ? err.message : String(err || 'Connection test failed')}`,
                            },
                        };
                    }
                    void pullHubState();
                    renderPopover();
                    return;
                }
                case 'agy-official-toggle': {
                    const enabled = value === 'true';
                    await ipc.invoke((0, types_1.hubIpcChannel)('agy-official-action'), { action: 'toggle', enabled });
                    await pullHubState();
                    renderPopover();
                    return;
                }
                case 'agy-official-refresh': {
                    await ipc.invoke((0, types_1.hubIpcChannel)('agy-official-action'), { action: 'refresh' });
                    await pullHubState();
                    renderPopover();
                    return;
                }
                case 'agy-official-model-select': {
                    await ipc.invoke((0, types_1.hubIpcChannel)('agy-official-action'), { action: 'select-model', modelSlug: value });
                    await pullHubState();
                    renderPopover();
                    return;
                }
                case 'agy-official-revoke': {
                    await ipc.invoke((0, types_1.hubIpcChannel)('agy-official-action'), { action: 'revoke' });
                    await pullHubState();
                    renderPopover();
                    return;
                }
                case 'agy-official-emergency-stop': {
                    await ipc.invoke((0, types_1.hubIpcChannel)('agy-official-action'), { action: 'emergency-stop' });
                    await pullHubState();
                    renderPopover();
                    return;
                }
                case 'agy-official-clear-emergency-stop': {
                    await ipc.invoke((0, types_1.hubIpcChannel)('agy-official-action'), { action: 'clear-emergency-stop' });
                    await pullHubState();
                    renderPopover();
                    return;
                }
                case 'provider-cli-probe': {
                    const providerId = id || value;
                    if (!providerId)
                        return;
                    providerConnectionTests = {
                        ...providerConnectionTests,
                        [providerId]: { status: 'pending', summary: 'Probing CLI…' },
                    };
                    renderPopover();
                    try {
                        const res = (await ipc.invoke((0, types_1.hubIpcChannel)('provider-checkin-action'), 'cli-probe', {
                            providerId,
                        }));
                        const ok = Boolean(res && res.ok !== false && res.success !== false);
                        const count = Array.isArray(res?.models) ? res.models.length : 0;
                        providerConnectionTests = {
                            ...providerConnectionTests,
                            [providerId]: {
                                status: ok ? 'ok' : 'error',
                                summary: ok
                                    ? `✓ CLI probe OK (${count} model${count === 1 ? '' : 's'})`
                                    : `✗ ${res?.error || 'CLI probe failed'}`,
                            },
                        };
                        void pullHubState();
                    }
                    catch (err) {
                        providerConnectionTests = {
                            ...providerConnectionTests,
                            [providerId]: {
                                status: 'error',
                                summary: `✗ ${err instanceof Error ? err.message : String(err || 'CLI probe failed')}`,
                            },
                        };
                    }
                    renderPopover();
                    return;
                }
                case 'provider-checkin-refresh': {
                    const providerId = id || value;
                    if (!providerId)
                        return;
                    try {
                        await ipc.invoke((0, types_1.hubIpcChannel)('provider-checkin-action'), 'refresh-quota', { providerId });
                        void pullHubState();
                    }
                    catch {
                        /* quota refresh is best-effort */
                    }
                    renderPopover();
                    return;
                }
                case 'provider-account-switch': {
                    const accountKey = id || value;
                    if (!accountKey)
                        return;
                    try {
                        await ipc.invoke((0, types_1.hubIpcChannel)('provider-checkin-action'), 'switch-account', { accountKey });
                        void pullHubState();
                    }
                    catch {
                        /* account switch errors are reflected through hub state */
                    }
                    renderPopover();
                    return;
                }
                case 'wb-checkin-claim': {
                    const src = wbSourceFor();
                    const payload = wbIncludeSource(src)
                        ? { source: 'hud', sourceId: src }
                        : { source: 'hud' };
                    const res = (await ipc.invoke((0, types_1.hubIpcChannel)('workbuddy-action'), 'checkin-claim', payload));
                    const outcome = res?.result?.outcome ?? res?.outcome;
                    if (outcome === 'auth_required') {
                        if (wbIncludeSource(src)) {
                            await launchWorkbuddySourceLogin(src);
                        }
                        else {
                            await ipc.invoke((0, types_1.hubIpcChannel)('open-provider-login'), 'workbuddy');
                        }
                        return;
                    }
                    applyWorkbuddyV2Snapshot(src, res);
                    renderPopover();
                    return;
                }
                case 'wb-health-reset': {
                    const src = wbSourceFor();
                    const res = (wbIncludeSource(src)
                        ? await ipc.invoke((0, types_1.hubIpcChannel)('workbuddy-action'), 'health-reset', { sourceId: src })
                        : await ipc.invoke((0, types_1.hubIpcChannel)('workbuddy-action'), 'health-reset'));
                    applyWorkbuddyV2Snapshot(src, res);
                    renderPopover();
                    return;
                }
                case 'free-quota-reset-day': {
                    const src = wbSourceFor();
                    const payload = wbIncludeSource(src) ? { modelId: id, sourceId: src } : { modelId: id };
                    const res = (await ipc.invoke((0, types_1.hubIpcChannel)('workbuddy-action'), 'free-quota-reset-day', payload));
                    if (!applyWorkbuddyV2Snapshot(src, res))
                        void loadWorkbuddySnapshot(src);
                    void pullHubState();
                    renderPopover();
                    return;
                }
                case 'abort':
                    await ipc.invoke((0, types_1.hubIpcChannel)('abort-task'), id);
                    if (taskDetailState && taskDetailState.taskId === id) {
                        void fetchTaskDetail(id);
                    }
                    break;
                case 'abort-activity':
                    await ipc.invoke((0, types_1.hubIpcChannel)('abort-activity'), id);
                    if (taskDetailState && taskDetailState.taskId === id) {
                        void fetchTaskDetail(id);
                    }
                    break;
                case 'task-open': {
                    const taskId = String(id || '').trim();
                    if (!taskId)
                        return;
                    taskDetailState = { taskId, loading: true, draft: '' };
                    renderPopover({ force: true });
                    subagentDetailPane?.open(taskId);
                    void fetchTaskDetail(taskId);
                    return;
                }
                case 'task-close':
                    taskDetailState = null;
                    renderPopover({ force: true });
                    return;
                case 'task-refresh':
                    if (!taskDetailState)
                        return;
                    await fetchTaskDetail(taskDetailState.taskId);
                    return;
                case 'task-send': {
                    if (!taskDetailState)
                        return;
                    const taskId = taskDetailState.taskId;
                    const textarea = popover?.querySelector('textarea[data-agy-hub-input="task-message"]');
                    const message = String(textarea ? textarea.value : taskDetailState.draft ?? '').trim();
                    if (!message) {
                        taskDetailState = {
                            ...taskDetailState,
                            sendError: 'Message cannot be empty.',
                            sendNotice: undefined,
                        };
                        renderPopover({ force: true });
                        return;
                    }
                    taskDetailState = {
                        ...taskDetailState,
                        sendBusy: true,
                        sendError: undefined,
                        sendNotice: undefined,
                        draft: message,
                    };
                    renderPopover({ force: true });
                    try {
                        const res = (await ipc.invoke((0, types_1.hubIpcChannel)('send-task-message'), taskId, message));
                        const ok = !!(res && (res.ok === true || res.accepted === true || res.success === true));
                        if (!taskDetailState || taskDetailState.taskId !== taskId)
                            return;
                        if (ok) {
                            taskDetailState = {
                                ...taskDetailState,
                                sendBusy: false,
                                draft: '',
                                sendNotice: 'Message sent.',
                            };
                            void pullHubState();
                        }
                        else {
                            taskDetailState = {
                                ...taskDetailState,
                                sendBusy: false,
                                sendError: String(res?.error || res?.code || 'Send failed'),
                            };
                        }
                    }
                    catch (error) {
                        if (!taskDetailState || taskDetailState.taskId !== taskId)
                            return;
                        taskDetailState = {
                            ...taskDetailState,
                            sendBusy: false,
                            sendError: error instanceof Error && error.message ? error.message : String(error || 'Send failed'),
                        };
                    }
                    await fetchTaskDetail(taskId);
                    return;
                }
                case 'task-close-backdrop':
                    taskDetailState = null;
                    renderPopover({ force: true });
                    return;
                case 'abort-orchestrator': {
                    const safeRunId = typeof id === 'string' ? id.trim() : '';
                    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(safeRunId) || safeRunId.includes('..')) {
                        return;
                    }
                    await ipc.invoke((0, types_1.hubIpcChannel)('abort-activity'), safeRunId);
                    break;
                }
                case 'recover-activity':
                    await ipc.invoke((0, types_1.hubIpcChannel)('recover-activity'), id);
                    break;
                case 'set-active-subagent':
                    await ipc.invoke((0, types_1.hubIpcChannel)('set-active-subagent'), withSessionScope({ providerId: id }));
                    break;
                case 'subagent-override': {
                    const existingTarget = snapshot?.state?.subagentOverrides?.[id]?.target;
                    let policy = null;
                    if (value === 'inherit') {
                        policy = null;
                    }
                    else if (value === 'free_then_cheap') {
                        policy = { mode: 'free_then_cheap' };
                    }
                    else if (value === 'lock' || value === 'fixed') {
                        policy = existingTarget ? { mode: 'lock', target: existingTarget } : { mode: 'lock' };
                    }
                    else if (value.startsWith('lock:') || value.startsWith('fixed:')) {
                        const suffix = value.slice(value.indexOf(':') + 1);
                        const target = suffix || existingTarget;
                        policy = target ? { mode: 'lock', target } : { mode: 'lock' };
                    }
                    await ipc.invoke((0, types_1.hubIpcChannel)('set-subagent-override'), id, policy);
                    break;
                }
                case 'apply-free-cheap-fast': {
                    await ipc.invoke((0, types_1.hubIpcChannel)('set-subagent-override'), 'offload_fast_task', { mode: 'free_then_cheap' });
                    await ipc.invoke((0, types_1.hubIpcChannel)('set-subagent-override'), 'research', { mode: 'free_then_cheap' });
                    break;
                }
                case 'cli-login-new-account': {
                    const providerId = (controlAttr('data-agy-hub-value') ?? id.trim()).trim();
                    if (!providerId)
                        return;
                    const edition = controlAttr('data-agy-hub-edition');
                    const sourceId = controlAttr('data-agy-hub-source');
                    const labelInput = findCliAccountLabelInput('cli-new-account-label', providerId);
                    const accountLabel = labelInput?.value.trim() || '';
                    if (labelInput)
                        labelInput.value = '';
                    await ipc.invoke((0, types_1.hubIpcChannel)('open-provider-login'), {
                        providerId,
                        ...(sourceId ? { sourceId } : {}),
                        ...(edition ? { edition } : {}),
                        loginNewAccount: true,
                        ...(accountLabel ? { accountLabel } : {}),
                    });
                    await refreshCliAccountState(sourceId);
                    return;
                }
                case 'cli-account-login': {
                    const parsed = parseCliAccountValue();
                    if (!parsed)
                        return;
                    const edition = controlAttr('data-agy-hub-edition');
                    const sourceId = controlAttr('data-agy-hub-source');
                    await ipc.invoke((0, types_1.hubIpcChannel)('open-provider-login'), {
                        providerId: parsed.providerId,
                        accountKey: parsed.accountKey,
                        ...(sourceId ? { sourceId } : {}),
                        ...(edition ? { edition } : {}),
                    });
                    await refreshCliAccountState(sourceId);
                    return;
                }
                case 'cli-account-activate': {
                    const parsed = parseCliAccountValue();
                    if (!parsed)
                        return;
                    await ipc.invoke((0, types_1.hubIpcChannel)('provider-checkin-action'), 'switch-account', {
                        providerId: parsed.providerId,
                        accountKey: parsed.accountKey,
                    });
                    await refreshCliAccountState(controlAttr('data-agy-hub-source'));
                    return;
                }
                case 'cli-account-rename': {
                    const parsed = parseCliAccountValue();
                    if (!parsed)
                        return;
                    const currentLabel = controlAttr('data-agy-hub-label') || '';
                    const labelInput = findCliAccountLabelInput('cli-account-label', parsed.providerId, parsed.accountKey);
                    let nextLabel = labelInput?.value.trim() || '';
                    if (labelInput)
                        labelInput.value = '';
                    if (!nextLabel) {
                        const prompted = typeof window !== 'undefined' && typeof window.prompt === 'function'
                            ? window.prompt('Account label', currentLabel)
                            : null;
                        nextLabel = (prompted ?? '').trim();
                    }
                    if (!nextLabel)
                        return;
                    await ipc.invoke((0, types_1.hubIpcChannel)('provider-checkin-action'), 'rename-account', {
                        providerId: parsed.providerId,
                        accountKey: parsed.accountKey,
                        label: nextLabel,
                    });
                    await refreshCliAccountState(controlAttr('data-agy-hub-source'));
                    return;
                }
                case 'cli-account-remove': {
                    const parsed = parseCliAccountValue();
                    if (!parsed)
                        return;
                    await ipc.invoke((0, types_1.hubIpcChannel)('provider-checkin-action'), 'remove-account', {
                        providerId: parsed.providerId,
                        accountKey: parsed.accountKey,
                    });
                    await refreshCliAccountState(controlAttr('data-agy-hub-source'));
                    return;
                }
                case 'open-login': {
                    if ((0, types_1.isProviderCheckinId)(id)) {
                        if (providerAuthBusy === id)
                            return;
                        providerAuthBusy = id;
                        providerAuthStatus = { ...providerAuthStatus, [id]: 'Starting authorization…' };
                        renderPopover();
                        let res;
                        try {
                            res = (await ipc.invoke((0, types_1.hubIpcChannel)('open-provider-login'), id));
                        }
                        catch (error) {
                            res = { ok: false, message: error instanceof Error ? error.message : 'Authorization failed' };
                        }
                        const ok = res?.ok === true && res?.loggedIn !== false;
                        providerAuthBusy = null;
                        providerAuthStatus = {
                            ...providerAuthStatus,
                            [id]: ok
                                ? res?.message || 'Authorization complete.'
                                : res?.message || res?.error || 'Authorization failed',
                        };
                        if (ok) {
                            try {
                                await pullHubState(true);
                            }
                            catch {
                                /* state refresh is best-effort */
                            }
                        }
                        renderPopover();
                        return;
                    }
                    if ((0, types_1.isWorkbuddyProviderId)(id)) {
                        const isLegacyNonPerSource = id === 'workbuddy' && !shouldUsePerSourceWorkbuddy();
                        if (isLegacyNonPerSource) {
                            resetWbLoginStatusForSource(activeWorkbuddySourceId());
                            wbLoginModalOpen = true;
                            renderPopover();
                            return;
                        }
                        const sourceId = id === types_1.WORKBUDDY_SOURCE_CN || id === types_1.WORKBUDDY_SOURCE_INTL
                            ? id
                            : sourceAttrSource ?? activeWorkbuddySourceId();
                        await launchWorkbuddySourceLogin(sourceId);
                        return;
                    }
                    await ipc.invoke((0, types_1.hubIpcChannel)('open-provider-login'), id);
                    return;
                }
                case 'wb-login-cancel': {
                    wbLoginModalOpen = false;
                    renderPopover();
                    return;
                }
                case 'wb-login-region': {
                    const isLegacyRegion = !shouldUsePerSourceWorkbuddy() &&
                        (selectedProviderId === 'workbuddy' || selectedProviderId === 'workbuddy_cli') &&
                        !sourceAttrSource;
                    if (isLegacyRegion) {
                        const edition = (0, types_1.normalizeWorkbuddyEdition)(value);
                        wbLoginModalOpen = false;
                        const targetSource = activeWorkbuddySourceId();
                        wbLoginPendingEdition = edition;
                        wbLoginPendingEditionBySource = { ...wbLoginPendingEditionBySource, [targetSource]: edition };
                        setWbLoginStatusForSource(targetSource, 'Redirecting to web login…', 'pending', 15000);
                        const loginRes = (await ipc.invoke((0, types_1.hubIpcChannel)('open-provider-login'), {
                            providerId: 'workbuddy',
                            edition,
                        }));
                        if (loginRes?.loggedIn === true) {
                            const resolvedEd = (0, types_1.normalizeWorkbuddyEdition)(loginRes.edition ?? edition);
                            wbLoginPendingEdition = null;
                            setWbLoginStatusForSource(targetSource, `\u2713 WorkBuddy signed in (${(0, providerCards_1.getWorkbuddyEditionLabel)(resolvedEd)})`, 'success', 8000);
                            void pullHubState();
                            void loadWorkbuddySnapshot(targetSource);
                        }
                        else if (loginRes && loginRes.ok === false) {
                            setWbLoginStatusForSource(targetSource, loginRes.message || 'WorkBuddy sign-in failed', 'error', 6000);
                        }
                        return;
                    }
                    const regionValueSource = (0, types_1.normalizeHudWorkbuddySourceId)(value);
                    const targetSource = sourceAttrSource ??
                        regionValueSource ??
                        ((0, types_1.normalizeWorkbuddyEdition)(value) === 'intl' ? types_1.WORKBUDDY_SOURCE_INTL : activeWorkbuddySourceId());
                    await launchWorkbuddySourceLogin(targetSource);
                    return;
                }
                case 'provider-menu-delete': {
                    const menu = providerContextMenu;
                    if (!menu)
                        return;
                    const pid = menu.providerId;
                    const tasks = snapshot?.state?.tasks || [];
                    const runningTasks = tasks.filter((t) => (t.status === 'running' || t.status === 'queued') &&
                        typeof t.provider === 'string' &&
                        (t.provider === pid || t.provider.startsWith(pid + ':'))).length;
                    providerContextMenu = { ...menu, confirmDelete: true, runningTasks };
                    renderPopover();
                    return;
                }
                case 'provider-menu-cancel-delete': {
                    const menu = providerContextMenu;
                    if (!menu)
                        return;
                    providerContextMenu = { ...menu, confirmDelete: false };
                    renderPopover();
                    return;
                }
                case 'provider-menu-confirm-delete': {
                    const menu = providerContextMenu;
                    const pid = menu?.providerId || id;
                    const source = menu?.source;
                    const tasks = snapshot?.state?.tasks || [];
                    const running = menu?.runningTasks ??
                        tasks.filter((t) => (t.status === 'running' || t.status === 'queued') &&
                            typeof t.provider === 'string' &&
                            (t.provider === pid || t.provider.startsWith(pid + ':'))).length;
                    providerContextMenu = null;
                    try {
                        const res = await ipc.invoke((0, types_1.hubIpcChannel)('delete-provider'), {
                            providerId: pid,
                            ...(source ? { source } : {}),
                            ...(running > 0 ? { force: true } : {}),
                        });
                        if (res && res.success !== false) {
                            if (selectedProviderId === pid || (0, types_1.hudProviderIdsMatch)(selectedProviderId, pid)) {
                                selectedProviderId = 'overview';
                            }
                            providerFetchStatus = null;
                            providerPricingStatus = null;
                            providerPriceEditOpen = false;
                            providerPriceEditModelId = '';
                        }
                    }
                    catch (err) {
                        providerFetchStatus = {
                            providerId: pid,
                            status: 'error',
                            message: err instanceof Error ? err.message : String(err || 'Delete failed'),
                        };
                    }
                    renderPopover();
                    void pullHubState(true);
                    return;
                }
                case 'provider-menu-reset': {
                    const pid = providerContextMenu?.providerId || id;
                    providerContextMenu = null;
                    try {
                        await ipc.invoke((0, types_1.hubIpcChannel)('set-provider-disabled'), pid, false);
                        await ipc.invoke((0, types_1.hubIpcChannel)('set-provider-setting'), pid, {
                            selectedModel: undefined,
                            thinkingLevel: 'off',
                        });
                        providerFetchStatus = { providerId: pid, status: 'ok', message: 'Provider reset to defaults' };
                    }
                    catch (err) {
                        providerFetchStatus = {
                            providerId: pid,
                            status: 'error',
                            message: err instanceof Error ? err.message : String(err || 'Reset failed'),
                        };
                    }
                    providerPricingStatus = null;
                    providerPriceEditOpen = false;
                    providerPriceEditModelId = '';
                    renderPopover();
                    void pullHubState(true);
                    return;
                }
                case 'provider-menu-promote': {
                    const pid = providerContextMenu?.providerId || id;
                    providerContextMenu = null;
                    const p = snapshot?.providers?.find((x) => x.id === pid || (0, types_1.hudProviderIdsMatch)(x.id, pid));
                    if (!p)
                        return;
                    if (!p.baseUrl) {
                        providerFetchStatus = { providerId: pid, status: 'error', message: 'No baseUrl configured for this custom model provider' };
                        renderPopover();
                        return;
                    }
                    try {
                        const models = (p.models || []).map((m) => ({ ...m }));
                        const res = await ipc.invoke((0, types_1.hubIpcChannel)('add-provider'), {
                            label: p.label || pid,
                            kind: p.category === 'local' ? 'local' : 'api',
                            baseUrl: p.baseUrl,
                            apiFormat: 'auto',
                            defaultModel: models[0]?.id || 'default',
                            ...(models.length > 0 ? { models } : {}),
                        });
                        if (res && res.success !== false) {
                            providerFetchStatus = { providerId: pid, status: 'ok', message: 'Promoted to Hub provider' };
                        }
                        else {
                            providerFetchStatus = { providerId: pid, status: 'error', message: (res && res.error) || 'Promote failed' };
                        }
                    }
                    catch (err) {
                        providerFetchStatus = {
                            providerId: pid,
                            status: 'error',
                            message: err instanceof Error ? err.message : String(err || 'Promote failed'),
                        };
                    }
                    renderPopover();
                    void pullHubState(true);
                    return;
                }
                case 'provider-menu-close':
                    providerContextMenu = null;
                    renderPopover();
                    return;
                case 'provider-menu-fetch-models': {
                    const pid = providerContextMenu?.providerId || id;
                    providerContextMenu = null;
                    await fetchProviderModelsForCard(pid);
                    return;
                }
                case 'provider-menu-refresh-pricing': {
                    const pid = providerContextMenu?.providerId || id;
                    providerContextMenu = null;
                    await refreshProviderPricingForCard(pid);
                    return;
                }
                case 'provider-menu-toggle-disabled': {
                    const pid = providerContextMenu?.providerId || id;
                    const sid = effectiveScopeSessionId();
                    const effectiveDisabled = (sid && Array.isArray(snapshot?.state?.sessionSettings?.[sid]?.disabledProviders)
                        ? snapshot.state.sessionSettings[sid].disabledProviders
                        : snapshot?.state?.disabledProviders) ?? [];
                    const currentlyDisabled = effectiveDisabled.some((entry) => String(entry || '').trim().toLowerCase() === String(pid || '').trim().toLowerCase());
                    providerContextMenu = null;
                    await ipc.invoke((0, types_1.hubIpcChannel)('set-provider-disabled'), pid, !currentlyDisabled, sid);
                    renderPopover();
                    void pullHubState(true);
                    return;
                }
                case 'toggle-provider-disabled': {
                    const sid = effectiveScopeSessionId();
                    const effectiveDisabled = (sid && Array.isArray(snapshot?.state?.sessionSettings?.[sid]?.disabledProviders)
                        ? snapshot.state.sessionSettings[sid].disabledProviders
                        : snapshot?.state?.disabledProviders) ?? [];
                    const currentlyDisabled = effectiveDisabled.some((entry) => String(entry || '').trim().toLowerCase() === String(id || '').trim().toLowerCase());
                    await ipc.invoke((0, types_1.hubIpcChannel)('set-provider-disabled'), id, !currentlyDisabled, sid);
                    break;
                }
                case 'toggle-low-privacy': {
                    const sid = effectiveScopeSessionId();
                    if (!sid) {
                        lowPrivacyStatus = 'Low-privacy toggle needs an active conversation in Session scope.';
                        renderPopover();
                        return;
                    }
                    const members = Array.isArray(snapshot?.state?.lowPrivacyProviders)
                        ? snapshot.state.lowPrivacyProviders.filter((v) => typeof v === 'string' && v.trim().length > 0)
                        : [];
                    if (members.length === 0) {
                        lowPrivacyStatus = 'Low-Privacy Group is empty — check providers under Low-Privacy Group first.';
                        renderPopover();
                        return;
                    }
                    const sessionFlag = snapshot?.state?.sessionSettings?.[sid]?.lowPrivacyDisabled === true;
                    const currentlyOn = snapshot?.state?.lowPrivacyDisabledForSession === true || sessionFlag;
                    try {
                        const res = await ipc.invoke((0, types_1.hubIpcChannel)('set-low-privacy'), {
                            disabled: !currentlyOn,
                            sessionId: sid,
                        });
                        if (res && (res.ok === false || res.success === false)) {
                            lowPrivacyStatus = `Low-privacy toggle failed: ${res.message || res.error || 'unknown error'}`;
                        }
                        else {
                            if (res?.state && snapshot) {
                                snapshot = { ...snapshot, state: res.state };
                                invalidateSnapshotDerivedCaches();
                            }
                            lowPrivacyStatus = '';
                        }
                    }
                    catch (err) {
                        lowPrivacyStatus = `Low-privacy toggle failed: ${err instanceof Error ? err.message : String(err || 'unknown error')}`;
                    }
                    void pullHubState(true);
                    renderPopover();
                    return;
                }
                case 'toggle-low-privacy-member': {
                    const pid = String(id || '').trim();
                    if (!pid)
                        return;
                    const current = new Set(Array.isArray(snapshot?.state?.lowPrivacyProviders)
                        ? snapshot.state.lowPrivacyProviders.filter((v) => typeof v === 'string' && v.trim().length > 0)
                        : []);
                    if (current.has(pid))
                        current.delete(pid);
                    else
                        current.add(pid);
                    const providerIds = [...current].sort();
                    const sid = effectiveScopeSessionId();
                    try {
                        const res = await ipc.invoke((0, types_1.hubIpcChannel)('set-low-privacy'), {
                            providerIds,
                            ...(sid ? { sessionId: sid } : {}),
                        });
                        if (res && (res.ok === false || res.success === false)) {
                            lowPrivacyStatus = `Low-Privacy Group update failed: ${res.message || res.error || 'unknown error'}`;
                        }
                        else {
                            if (res?.state && snapshot) {
                                snapshot = { ...snapshot, state: res.state };
                                invalidateSnapshotDerivedCaches();
                            }
                            else if (snapshot) {
                                snapshot = {
                                    ...snapshot,
                                    state: { ...snapshot.state, lowPrivacyProviders: providerIds },
                                };
                                invalidateSnapshotDerivedCaches();
                            }
                            lowPrivacyStatus = '';
                        }
                    }
                    catch (err) {
                        lowPrivacyStatus = `Low-Privacy Group update failed: ${err instanceof Error ? err.message : String(err || 'unknown error')}`;
                    }
                    void pullHubState(true);
                    renderPopover();
                    return;
                }
                case 'wb-verify':
                case 'wb-logout':
                case 'wb-switch-account': {
                    const src = wbSourceFor();
                    const action = control === 'wb-verify'
                        ? 'verify'
                        : control === 'wb-logout'
                            ? 'logout'
                            : 'login';
                    const payload = action === 'login'
                        ? { sourceId: src, forceReauth: true }
                        : { sourceId: src };
                    try {
                        if (action === 'verify') {
                            setWbLoginStatusForSource(src, 'Testing connection…', 'pending', 15000);
                        }
                        else if (action === 'login') {
                            resetWbLoginStatusForSource(src);
                            setWbLoginStatusForSource(src, 'Switching account…', 'pending', 15000);
                        }
                        else {
                            setWbLoginStatusForSource(src, 'Disconnecting…', 'pending', 15000);
                        }
                        const res = (await ipc.invoke((0, types_1.hubIpcChannel)('workbuddy-action'), action, payload));
                        const ok = Boolean(res && res.ok !== false && res.success !== false);
                        if (ok) {
                            if (!applyWorkbuddyV2Snapshot(src, res))
                                void loadWorkbuddySnapshot(src);
                            if (action === 'verify') {
                                setWbLoginStatusForSource(src, '✓ Connected', 'success', 6000);
                            }
                            else if (action === 'logout') {
                                setWbLoginStatusForSource(src, 'Disconnected', 'success', 6000);
                            }
                            else {
                                setWbLoginStatusForSource(src, '✓ Account switched', 'success', 8000);
                            }
                        }
                        else {
                            void loadWorkbuddySnapshot(src);
                            const errorText = res?.message ||
                                res?.error ||
                                res?.result?.error ||
                                res?.result?.message ||
                                'Operation failed';
                            setWbLoginStatusForSource(src, errorText, 'error', 6000);
                        }
                        await pullHubState();
                        renderPopover();
                    }
                    catch (error) {
                        const msg = error instanceof Error && error.message
                            ? error.message
                            : String(error || 'Operation failed');
                        setWbLoginStatusForSource(src, msg, 'error', 6000);
                    }
                    return;
                }
                case 'trae-worker-save': {
                    if (traeWorkerBusy)
                        return;
                    const exePath = readPopoverInput('[data-agy-hub-input="trae-exe-path"]');
                    const cdpPortRaw = readPopoverInput('[data-agy-hub-input="trae-cdp-port"]');
                    const mcpPortRaw = readPopoverInput('[data-agy-hub-input="trae-mcp-port"]');
                    const selectorsPath = readPopoverInput('[data-agy-hub-input="trae-selectors-path"]');
                    const userDataDir = readPopoverInput('[data-agy-hub-input="trae-user-data-dir"]');
                    const extensionsDir = readPopoverInput('[data-agy-hub-input="trae-extensions-dir"]');
                    const lifecycleEl = popover?.querySelector('[data-agy-hub-input="trae-lifecycle-mode"]');
                    const idleTtlSecRaw = readPopoverInput('[data-agy-hub-input="trae-idle-ttl-sec"]');
                    const offscreenEl = popover?.querySelector('[data-agy-hub-input="trae-offscreen-window"]');
                    const slimEl = popover?.querySelector('[data-agy-hub-input="trae-slim-profile"]');
                    const profileSeedDir = readPopoverInput('[data-agy-hub-input="trae-profile-seed-dir"]');
                    const lightweightEl = popover?.querySelector('[data-agy-hub-input="trae-lightweight-mode"]');
                    const payload = {
                        exePath,
                        lightweightMode: Boolean(lightweightEl?.checked),
                        userDataDir,
                        extensionsDir,
                        offscreenWindow: Boolean(offscreenEl?.checked),
                        slimProfile: Boolean(slimEl?.checked),
                        profileSeedDir,
                    };
                    if (cdpPortRaw)
                        payload.cdpPort = Number(cdpPortRaw);
                    if (mcpPortRaw)
                        payload.mcpPort = Number(mcpPortRaw);
                    if (selectorsPath)
                        payload.selectorsPath = selectorsPath;
                    if (lifecycleEl && (lifecycleEl.value === 'on_demand' || lifecycleEl.value === 'persistent')) {
                        payload.lifecycleMode = lifecycleEl.value;
                    }
                    if (idleTtlSecRaw) {
                        const idleSec = Number(idleTtlSecRaw);
                        if (Number.isFinite(idleSec) && idleSec > 0)
                            payload.idleTtlMs = Math.round(idleSec * 1000);
                    }
                    traeWorkerBusy = true;
                    traeWorkerStatusText = 'Saving TRAE worker config...';
                    blurPopoverFocus();
                    renderPopover();
                    try {
                        const res = await ipc.invoke((0, types_1.hubIpcChannel)('trae-worker-action'), 'config', payload);
                        const ok = Boolean(res && res.success !== false && res.ok !== false);
                        traeWorkerStatusText = ok
                            ? 'TRAE worker config saved.'
                            : `Save failed: ${(res && (res.error || res.message)) || 'unknown error'}`;
                    }
                    catch (err) {
                        traeWorkerStatusText = `Save failed: ${err instanceof Error ? err.message : String(err || 'unknown error')}`;
                    }
                    finally {
                        traeWorkerBusy = false;
                    }
                    await pullHubState();
                    renderPopover();
                    return;
                }
                case 'trae-worker-save-selectors': {
                    if (traeWorkerBusy)
                        return;
                    const area = popover?.querySelector('[data-agy-hub-input="trae-selectors-json"]');
                    const raw = area ? area.value.trim() : '';
                    if (!raw) {
                        traeWorkerStatusText = 'Paste trae-selectors.json content first.';
                        renderPopover();
                        return;
                    }
                    traeWorkerBusy = true;
                    traeWorkerStatusText = 'Saving selectors...';
                    renderPopover();
                    try {
                        const res = await ipc.invoke((0, types_1.hubIpcChannel)('trae-worker-action'), 'selectors', {
                            content: raw,
                        });
                        const ok = Boolean(res && res.success !== false && res.ok !== false);
                        if (ok) {
                            const c = res?.selectors?.counts;
                            traeWorkerStatusText =
                                'Selectors saved and hot-reloaded.' +
                                    (c
                                        ? ` (newChat ${c.newChat}, chatInput ${c.chatInput}, sendButton ${c.sendButton}, stopButton ${c.stopButton}, lastReply ${c.lastReply})`
                                        : '');
                            if (area)
                                area.value = '';
                        }
                        else {
                            traeWorkerStatusText = `Selectors save failed: ${(res && (res.error || res.message)) || 'invalid JSON'}`;
                        }
                    }
                    catch (err) {
                        traeWorkerStatusText = `Selectors save failed: ${err instanceof Error ? err.message : String(err || 'unknown error')}`;
                    }
                    finally {
                        traeWorkerBusy = false;
                    }
                    await pullHubState();
                    renderPopover();
                    return;
                }
                case 'trae-worker-launch': {
                    if (traeWorkerBusy)
                        return;
                    traeWorkerBusy = true;
                    traeWorkerStatusText = 'Launching TRAE with CDP...';
                    blurPopoverFocus();
                    renderPopover();
                    try {
                        const res = await ipc.invoke((0, types_1.hubIpcChannel)('trae-worker-action'), 'launch');
                        const ok = Boolean(res && res.success !== false && res.ok !== false);
                        if (ok) {
                            const args = Array.isArray(res.args) ? res.args.join(' ') : '';
                            traeWorkerStatusText = `TRAE launch requested${typeof res.pid === 'number' ? ` (pid ${res.pid})` : ''}${args ? `: ${args}` : ''}`;
                        }
                        else {
                            traeWorkerStatusText = `Launch failed: ${(res && (res.error || res.message)) || 'unknown error'}`;
                        }
                    }
                    catch (err) {
                        traeWorkerStatusText = `Launch failed: ${err instanceof Error ? err.message : String(err || 'unknown error')}`;
                    }
                    finally {
                        traeWorkerBusy = false;
                    }
                    await pullHubState();
                    renderPopover();
                    return;
                }
                case 'trae-worker-self-check': {
                    if (traeWorkerBusy)
                        return;
                    traeWorkerBusy = true;
                    traeWorkerStatusText = 'Running TRAE worker self-check...';
                    blurPopoverFocus();
                    renderPopover();
                    try {
                        const res = await ipc.invoke((0, types_1.hubIpcChannel)('trae-worker-action'), 'self-check');
                        const r = res && res.result;
                        if (r) {
                            const cdp = r.cdp?.ok ? 'OK' : `FAIL${r.cdp?.error ? ` (${r.cdp.error})` : ''}`;
                            const mcp = r.mcp?.ok ? 'OK' : `FAIL${r.mcp?.error ? ` (${r.mcp.error})` : ''}`;
                            const sel = r.selectors?.ok
                                ? 'OK'
                                : `FAIL${r.selectors?.error ? ` (${r.selectors.error})` : ''}`;
                            traeWorkerStatusText = `Self-check ${r.ok ? 'passed' : 'failed'}: CDP ${cdp}; MCP ${mcp}; Selectors ${sel}`;
                        }
                        else {
                            traeWorkerStatusText = `Self-check failed: ${(res && (res.error || res.message)) || 'no result'}`;
                        }
                    }
                    catch (err) {
                        traeWorkerStatusText = `Self-check failed: ${err instanceof Error ? err.message : String(err || 'unknown error')}`;
                    }
                    finally {
                        traeWorkerBusy = false;
                    }
                    await pullHubState();
                    renderPopover();
                    return;
                }
                case 'trae-worker-copy-mcp': {
                    if (traeWorkerBusy)
                        return;
                    traeWorkerBusy = true;
                    traeWorkerStatusText = 'Preparing .trae/mcp.json...';
                    blurPopoverFocus();
                    renderPopover();
                    try {
                        const res = await ipc.invoke((0, types_1.hubIpcChannel)('trae-worker-action'), 'mcp-config');
                        const json = typeof res?.json === 'string'
                            ? res.json
                            : res?.mcpConfig
                                ? JSON.stringify(res.mcpConfig, null, 2)
                                : '';
                        if (!json) {
                            traeWorkerStatusText = `Copy failed: ${(res && (res.error || res.message)) || 'no config returned'}`;
                        }
                        else {
                            let copied = false;
                            try {
                                const nav = win.navigator;
                                const writeText = nav?.clipboard?.writeText;
                                if (typeof writeText === 'function') {
                                    await writeText.call(nav?.clipboard, json);
                                    copied = true;
                                }
                            }
                            catch {
                                copied = false;
                            }
                            if (!copied) {
                                try {
                                    const area = doc.createElement('textarea');
                                    area.value = json;
                                    area.setAttribute('readonly', 'true');
                                    area.style.position = 'fixed';
                                    area.style.opacity = '0';
                                    doc.body.appendChild(area);
                                    area.select();
                                    copied = doc.execCommand('copy');
                                    doc.body.removeChild(area);
                                }
                                catch {
                                    copied = false;
                                }
                            }
                            traeWorkerStatusText = copied
                                ? 'Copied .trae/mcp.json to clipboard (paste into <workspace>/.trae/mcp.json).'
                                : 'Clipboard unavailable; copy the local MCP config from the panel manually.';
                        }
                    }
                    catch (err) {
                        traeWorkerStatusText = `Copy failed: ${err instanceof Error ? err.message : String(err || 'unknown error')}`;
                    }
                    finally {
                        traeWorkerBusy = false;
                    }
                    renderPopover();
                    return;
                }
                case 'trae-worker-rotate-token': {
                    if (traeWorkerBusy)
                        return;
                    traeWorkerBusy = true;
                    traeWorkerStatusText = 'Rotating local token...';
                    blurPopoverFocus();
                    renderPopover();
                    try {
                        const res = await ipc.invoke((0, types_1.hubIpcChannel)('trae-worker-action'), 'rotate-token');
                        const ok = Boolean(res && res.success !== false && res.ok !== false);
                        traeWorkerStatusText = ok
                            ? 'Local token rotated. Copy .trae/mcp.json again and update TRAE.'
                            : `Rotate failed: ${(res && (res.error || res.message)) || 'unknown error'}`;
                    }
                    catch (err) {
                        traeWorkerStatusText = `Rotate failed: ${err instanceof Error ? err.message : String(err || 'unknown error')}`;
                    }
                    finally {
                        traeWorkerBusy = false;
                    }
                    await pullHubState();
                    renderPopover();
                    return;
                }
                case 'trae-worker-clear-cooldown': {
                    if (traeWorkerBusy)
                        return;
                    traeWorkerBusy = true;
                    traeWorkerStatusText = 'Clearing TRAE cooldown...';
                    blurPopoverFocus();
                    renderPopover();
                    try {
                        const res = await ipc.invoke((0, types_1.hubIpcChannel)('trae-worker-action'), 'clear-cooldown');
                        const ok = Boolean(res && res.success !== false && res.ok !== false);
                        traeWorkerStatusText = ok
                            ? 'TRAE worker cooldown cleared.'
                            : `Clear cooldown failed: ${(res && (res.error || res.message)) || 'unknown error'}`;
                    }
                    catch (err) {
                        traeWorkerStatusText = `Clear cooldown failed: ${err instanceof Error ? err.message : String(err || 'unknown error')}`;
                    }
                    finally {
                        traeWorkerBusy = false;
                    }
                    await pullHubState();
                    renderPopover();
                    return;
                }
                default:
                    return;
            }
            await pullHubState();
        }
        catch {
            /* hub unavailable — legacy path still works */
        }
    }
    function syncTaskDetailFromSnapshot() {
        if (!taskDetailState?.detail?.task || !snapshot)
            return;
        const live = snapshot.state.tasks?.find((t) => t && t.taskId === taskDetailState.taskId);
        if (!live)
            return;
        taskDetailState = {
            ...taskDetailState,
            detail: {
                ...taskDetailState.detail,
                task: { ...taskDetailState.detail.task, ...live },
            },
        };
    }
    async function fetchTaskDetail(taskId) {
        if (!taskId)
            return;
        if (!taskDetailState || taskDetailState.taskId !== taskId) {
            taskDetailState = { taskId, loading: true };
        }
        else {
            taskDetailState = { ...taskDetailState, loading: true, error: undefined };
        }
        renderPopover({ force: true });
        try {
            const res = (await ipc.invoke((0, types_1.hubIpcChannel)('get-task'), taskId));
            if (!taskDetailState || taskDetailState.taskId !== taskId)
                return;
            if (res && res.success !== false && res.ok !== false && (res.task || res.ok === true)) {
                taskDetailState = {
                    ...taskDetailState,
                    loading: false,
                    error: undefined,
                    detail: {
                        task: res.task,
                        canMessage: res.canMessage === true,
                        ...(res.messageUnsupportedReason
                            ? { messageUnsupportedReason: String(res.messageUnsupportedReason) }
                            : {}),
                        ...(res.thinkingUnavailableReason
                            ? { thinkingUnavailableReason: String(res.thinkingUnavailableReason) }
                            : {}),
                    },
                };
            }
            else {
                taskDetailState = {
                    ...taskDetailState,
                    loading: false,
                    error: String(res?.error || res?.code || 'Task not found or already cleaned up.'),
                };
            }
        }
        catch (error) {
            if (!taskDetailState || taskDetailState.taskId !== taskId)
                return;
            taskDetailState = {
                ...taskDetailState,
                loading: false,
                error: error instanceof Error && error.message ? error.message : String(error || 'Unable to load task details'),
            };
        }
        renderPopover({ force: true });
    }
    function applySnapshot(next, background = false) {
        const resolvedNext = (0, types_1.withResolvedOrchestratorSummary)(next);
        const nextRev = snapshotRevisionOf(resolvedNext);
        const currentRev = snapshotRevisionOf(snapshot);
        if (resolvedNext && resolvedNext.state && nextRev !== null && currentRev !== null && nextRev < currentRev) {
            // Drop out-of-order stale revisions.
            return;
        }
        snapshot = resolvedNext && resolvedNext.state ? resolvedNext : null;
        invalidateSnapshotDerivedCaches();
        if (!subagentDetailPane && snapshot) {
            subagentDetailPane = (0, subagentDetailPane_1.createSubagentDetailPane)({
                doc,
                win,
                fetchTaskDetail: async (tid) => (await ipc.invoke((0, types_1.hubIpcChannel)('get-task'), tid)),
                onSendMessage: async (tid, msg) => (await ipc.invoke((0, types_1.hubIpcChannel)('send-task-message'), tid, msg)),
                onAbortTask: async (tid) => {
                    try {
                        await ipc.invoke((0, types_1.hubIpcChannel)('abort-task'), tid);
                    }
                    catch {
                        /* ignore abort errors */
                    }
                },
                onStateChange: () => {
                    sidebarSubagentMirror?.scanNow();
                },
            });
        }
        if (!inlineSubagentView && snapshot) {
            inlineSubagentView = (0, inlineSubagentView_1.createInlineSubagentView)({
                doc,
                win,
                ipc,
                now: nowFn,
                onOpenTaskDetail: (taskId) => {
                    const clean = String(taskId || '').trim();
                    if (!clean)
                        return;
                    subagentDetailPane?.open(clean);
                },
                onAbortTask: async (taskId) => {
                    try {
                        await ipc.invoke((0, types_1.hubIpcChannel)('abort-task'), taskId);
                    }
                    catch {
                        /* ignore abort errors */
                    }
                },
            });
        }
        if (!sidebarSubagentMirror && snapshot) {
            sidebarSubagentMirror = (0, sidebarSubagentMirror_1.createSidebarSubagentMirror)({
                doc,
                win,
                onOpenTask: (tid) => subagentDetailPane?.open(tid),
                getSelectedTaskId: () => subagentDetailPane?.getOpenTaskId() ?? null,
            });
        }
        inlineSubagentView?.updateSnapshot(snapshot);
        sidebarSubagentMirror?.updateSnapshot(snapshot);
        subagentDetailPane?.updateSnapshot(snapshot);
        if (snapshot) {
            lastHubStateAt = nowFn();
            subscribeLiveDelta();
            if (nextRev !== null) {
                revisionedHub = true;
                stopBodyMutationObserver();
            }
        }
        const ds = snapshot?.deepseekStats;
        if (ds && typeof ds === 'object' && ds.session && ds.today) {
            latestStats = ds;
            statsFreshFromSnapshotAt = nowFn();
        }
        else {
            statsFreshFromSnapshotAt = 0;
        }
        if (snapshot &&
            selectedProviderId !== 'overview' &&
            !snapshot.providers.some((p) => p.id === selectedProviderId || (0, types_1.hudProviderIdsMatch)(p.id, selectedProviderId)) &&
            !((0, types_1.isWorkbuddyProviderId)(selectedProviderId) &&
                (snapshot.providers.some((p) => (0, types_1.isWorkbuddyProviderId)(p.id)) ||
                    snapshot.workbuddySources ||
                    snapshot.state?.workbuddySources ||
                    snapshot.workbuddyQuad ||
                    snapshot.workbuddyModels ||
                    snapshot.workbuddyActiveSource ||
                    snapshot.state?.workbuddy ||
                    snapshot.state?.workbuddyActiveSource))) {
            selectedProviderId = (0, capsuleView_1.primaryProviderId)(snapshot);
        }
        const show = Boolean(snapshot) ||
            Boolean(latestStats && (latestStats.configured || latestStats.lastRequest || latestStats.balance));
        if (!show) {
            if (badge)
                removeBadge();
            return;
        }
        ensureBadge();
        const now = nowFn();
        if (!firstSeen)
            firstSeen = now;
        const autoOpened = maybeAutoOpenFreeAuth();
        const renderKey = buildRenderKey(now);
        if (badge && renderKey === lastRenderKey && !autoOpened)
            return;
        renderBadge();
        renderPopover({ background });
        if (autoOpened)
            syncFreeAuthCountdown();
        positionBadge();
        lastRenderKey = renderKey;
    }
    function pullHubState(background = false) {
        if (stopped)
            return Promise.resolve();
        if (hubStateInFlight)
            return hubStatePromise ?? Promise.resolve();
        hubStateInFlight = true;
        let invokePromise;
        try {
            const scopedSid = effectiveScopeSessionId();
            invokePromise = scopedSid
                ? ipc.invoke((0, types_1.hubIpcChannel)('get-state'), { sessionId: scopedSid })
                : ipc.invoke((0, types_1.hubIpcChannel)('get-state'));
        }
        catch {
            hubStateInFlight = false;
            return Promise.resolve();
        }
        const request = Promise.resolve(invokePromise)
            .then((snap) => {
            hubStateInFlight = false;
            hubStatePromise = null;
            if (stopped)
                return;
            if (snap && snap.state) {
                lastHubStateAt = nowFn();
                applySnapshot(snap, background);
            }
        })
            .catch(() => {
            hubStateInFlight = false;
            hubStatePromise = null;
        });
        hubStatePromise = request;
        return request;
    }
    function setSnapshot(next) {
        applySnapshot(next, false);
    }
    function clearWbLoginTimerForSource(sourceId) {
        const timer = wbLoginTimers[sourceId];
        if (timer) {
            clearTimeout(timer);
            const next = { ...wbLoginTimers };
            delete next[sourceId];
            wbLoginTimers = next;
        }
        if (sourceId === types_1.WORKBUDDY_SOURCE_CN && wbLoginStatusTimer) {
            clearTimeout(wbLoginStatusTimer);
            wbLoginStatusTimer = undefined;
        }
    }
    function resetWbLoginStatusForSource(sourceId) {
        clearWbLoginTimerForSource(sourceId);
        const next = { ...wbLoginStatusBySource };
        delete next[sourceId];
        wbLoginStatusBySource = next;
        if (sourceId === types_1.WORKBUDDY_SOURCE_CN) {
            wbLoginStatus = null;
            wbLoginStatusKind = null;
            wbLoginStatusTimer = undefined;
        }
    }
    function setWbLoginStatusForSource(sourceId, text, kind, durationMs = 0) {
        clearWbLoginTimerForSource(sourceId);
        wbLoginStatusBySource = { ...wbLoginStatusBySource, [sourceId]: { text, kind } };
        if (sourceId === types_1.WORKBUDDY_SOURCE_CN) {
            wbLoginStatus = text;
            wbLoginStatusKind = kind;
        }
        if (text && durationMs > 0) {
            const timer = setTimeout(() => {
                const nextTimers = { ...wbLoginTimers };
                delete nextTimers[sourceId];
                wbLoginTimers = nextTimers;
                const nextStatus = { ...wbLoginStatusBySource };
                delete nextStatus[sourceId];
                wbLoginStatusBySource = nextStatus;
                if (sourceId === types_1.WORKBUDDY_SOURCE_CN) {
                    wbLoginStatus = null;
                    wbLoginStatusKind = null;
                    wbLoginStatusTimer = undefined;
                }
                if (!stopped)
                    renderPopover();
            }, durationMs);
            wbLoginTimers = { ...wbLoginTimers, [sourceId]: timer };
            if (sourceId === types_1.WORKBUDDY_SOURCE_CN)
                wbLoginStatusTimer = timer;
        }
        if (!stopped)
            renderPopover();
    }
    function setWbLoginStatus(text, kind, durationMs = 0) {
        setWbLoginStatusForSource(types_1.WORKBUDDY_SOURCE_CN, text, kind, durationMs);
    }
    function resolveWorkbuddySourceForFlash(event, targetProvider) {
        const explicit = (0, types_1.normalizeHudWorkbuddySourceId)(event.sourceId);
        if (explicit)
            return explicit;
        if (targetProvider === types_1.WORKBUDDY_SOURCE_CN || targetProvider === types_1.WORKBUDDY_SOURCE_INTL) {
            return targetProvider;
        }
        if (targetProvider && (0, types_1.isWorkbuddyProviderId)(targetProvider)) {
            if (!shouldUsePerSourceWorkbuddy())
                return activeWorkbuddySourceId();
            if (event.edition !== undefined) {
                const ed = (0, types_1.normalizeWorkbuddyEdition)(event.edition);
                if (ed === 'intl')
                    return types_1.WORKBUDDY_SOURCE_INTL;
                if (ed === 'cn')
                    return types_1.WORKBUDDY_SOURCE_CN;
            }
            return types_1.WORKBUDDY_SOURCE_CN;
        }
        if (event.edition !== undefined) {
            const ed = (0, types_1.normalizeWorkbuddyEdition)(event.edition);
            if (ed === 'intl')
                return types_1.WORKBUDDY_SOURCE_INTL;
            if (ed === 'cn')
                return types_1.WORKBUDDY_SOURCE_CN;
        }
        return activeWorkbuddySourceId();
    }
    function flash(event) {
        flashEvent = { ...event, timestamp: event.timestamp ?? nowFn() };
        if (flashTimer)
            clearTimeout(flashTimer);
        flashTimer = setTimeout(() => {
            flashTimer = undefined;
            if (stopped)
                return;
            flashEvent = null;
            renderBadge();
        }, capsuleView_1.FLASH_DURATION_MS);
        const targetProvider = event.providerId ?? event.provider;
        const isWbFlash = !targetProvider || (0, types_1.isWorkbuddyProviderId)(targetProvider);
        const applyLoginSuccess = (loginEdition) => {
            const sourceId = resolveWorkbuddySourceForFlash(event, targetProvider);
            const pendingEd = wbLoginPendingEditionBySource[sourceId] ??
                (sourceId === types_1.WORKBUDDY_SOURCE_CN ? wbLoginPendingEdition : undefined);
            const resolvedEd = (0, types_1.normalizeWorkbuddyEdition)(event.edition ??
                pendingEd ??
                (sourceId === types_1.WORKBUDDY_SOURCE_INTL ? 'intl' : snapshot?.state?.workbuddy?.edition ?? 'cn'));
            const nextPending = { ...wbLoginPendingEditionBySource };
            delete nextPending[sourceId];
            wbLoginPendingEditionBySource = nextPending;
            if (sourceId === types_1.WORKBUDDY_SOURCE_CN)
                wbLoginPendingEdition = null;
            void loginEdition;
            setWbLoginStatusForSource(sourceId, `\u2713 WorkBuddy signed in (${(0, providerCards_1.getWorkbuddyEditionLabel)(resolvedEd)})`, 'success', 8000);
            void pullHubState();
            void loadWorkbuddySnapshot(sourceId);
        };
        if (event.kind === 'login_success' && isWbFlash) {
            applyLoginSuccess();
        }
        else if (event.kind === 'login_status' && isWbFlash) {
            const sourceId = resolveWorkbuddySourceForFlash(event, targetProvider);
            if (event.status === 'success') {
                applyLoginSuccess();
            }
            else if (event.status === 'error') {
                setWbLoginStatusForSource(sourceId, event.message || event.text || 'WorkBuddy sign-in failed', 'error', 6000);
            }
            else if (event.status === 'pending' && (event.message || event.text)) {
                setWbLoginStatusForSource(sourceId, event.message || event.text, 'pending', 15000);
            }
        }
        renderBadge();
    }
    /* --------------------------- push subscriptions ----------------------- */
    // Electron `ipcRenderer.on(ch, fn)` invokes `fn(event, payload)`, whereas unit
    // test mocks may invoke `fn(payload)` directly. Support both safely.
    const onStatePush = (...args) => {
        const snap = (args.length >= 2 ? args[1] : args[0]);
        if (snap && typeof snap === 'object' && 'state' in snap) {
            lastHubStateAt = nowFn();
            // Revisioned pushes are background renders so a closed popover is not
            // rebuilt; revision-less legacy fixtures keep their synchronous behavior.
            applySnapshot(snap, isRevisionedSnapshot(snap));
        }
    };
    const onFlashPush = (...args) => {
        const ev = (args.length >= 2 ? args[1] : args[0]);
        if (ev && typeof ev === 'object' && 'kind' in ev)
            flash(ev);
    };
    ipc.on('hub:state', onStatePush);
    ipc.on('hub:flash', onFlashPush);
    ipc.on('deepseek:dump-overlays', dumpOverlays);
    const replaceTrailingAge = (text, ageSec) => {
        const match = text.match(/(^| · )(\d+)s$/);
        if (match) {
            if (Number(match[2]) === ageSec)
                return text;
            const base = text.slice(0, text.length - match[0].length);
            return ageSec > 0 ? `${base}${match[1]}${ageSec}s` : base;
        }
        if (ageSec <= 0)
            return text;
        return text ? `${text} · ${ageSec}s` : `${ageSec}s`;
    };
    const updateMetaAge = (metaEl, startedAtMs, now) => {
        if (!Number.isFinite(startedAtMs))
            return;
        const ageSec = Math.max(0, Math.round((now - startedAtMs) / 1000));
        if (metaEl.childElementCount === 0) {
            const current = metaEl.textContent ?? '';
            const next = replaceTrailingAge(current, ageSec);
            if (next !== current)
                metaEl.textContent = next;
            return;
        }
        const textNode = Array.from(metaEl.childNodes).find((n) => n.nodeType === 3);
        if (!textNode)
            return;
        const current = textNode.nodeValue ?? '';
        const next = replaceTrailingAge(current, ageSec);
        if (next !== current)
            textNode.nodeValue = next;
    };
    // v28 T1/T2: lightweight 1s text updates (countdowns + active elapsed ages)
    // without re-rendering badge/popover DOM.
    const updateLiveText = (now) => {
        const snap = snapshot;
        if (!snap || !popover || !popoverRenderedOnce || !popover.classList.contains('agy-ds-pop-open')) {
            return;
        }
        const state = snap.state;
        const cooldowns = state?.cooldowns ?? {};
        const quotas = state?.quotas ?? {};
        for (let i = 0; i < cachedProviderRows.length; i++) {
            const leaf = cachedProviderRows[i];
            const until = cooldowns[leaf.id]?.until ?? quotas[leaf.id]?.cooldownUntil;
            if (!until || !(0, types_1.isCoolingDown)(until, now))
                continue;
            writeLeafText(leaf.statusEl, `cooldown ${(0, types_1.formatCountdown)(until, now)}`.trim());
        }
        for (let i = 0; i < cachedTaskRows.length; i++) {
            const leaf = cachedTaskRows[i];
            if (!leaf.active || !Number.isFinite(leaf.startedAtMs))
                continue;
            const ageSec = Math.max(0, Math.round((now - leaf.startedAtMs) / 1000));
            if (ageSec === leaf.lastAgeSec)
                continue;
            const next = formatMetaWithAge(leaf.ageBase, leaf.ageSep, ageSec) + leaf.ageSuffix;
            if (leaf.metaTarget.nodeType === 3) {
                writeLeafTextNode(leaf.metaTarget, next);
            }
            else {
                writeLeafText(leaf.metaTarget, next);
            }
            leaf.lastAgeSec = ageSec;
        }
    };
    const modernUiTick = (now) => {
        if (!snapshot || !badge)
            return;
        let phase;
        let settledSeq = null;
        try {
            const visual = getResolvedVisualState(now);
            phase = visual?.phase;
            settledSeq = visual && typeof visual.settledSeq === 'number' ? String(visual.settledSeq) : null;
        }
        catch {
            phase = undefined;
        }
        const capsule = capsuleCache?.capsule ?? badge.querySelector('.ag-capsule');
        const currentPhase = capsule?.getAttribute('data-state') ?? null;
        const currentSettled = capsule?.getAttribute('data-settled-seq') ?? null;
        const cooldownSig = getActiveCooldownSignature(now);
        const cooldownChanged = cooldownSig !== activeCooldownKeyLast;
        const phaseChanged = phase !== undefined && currentPhase !== null && phase !== currentPhase;
        const settledChanged = phase === 'settled' && settledSeq !== null && currentSettled !== settledSeq;
        if (phaseChanged || settledChanged || cooldownChanged) {
            renderBadge();
            if (popover && popover.classList.contains('agy-ds-pop-open'))
                renderPopover();
            return;
        }
        updateLiveText(now);
    };
    const LIVE_REFRESH_OPEN_MS = 1000;
    const LIVE_REFRESH_CLOSED_MS = 5000;
    // Live tick: revisioned push mode only patches time-dependent text locally
    // and uses low-frequency fallback pulls; revision-less legacy snapshots keep
    // the v27 polling cadence.
    liveRefreshTimer = setInterval(() => {
        // Pause all 1s live ticks while the host window is hidden or blurred, for
        // both revisioned push mode and legacy polling.
        if (stopped || doc.hidden || !windowFocused)
            return;
        const now = nowFn();
        const open = Boolean(popover?.classList.contains('agy-ds-pop-open'));
        if (revisionedHub) {
            modernUiTick(now);
            const fallbackMs = open ? MODERN_FALLBACK_OPEN_MS : MODERN_FALLBACK_CLOSED_MS;
            if (now - lastHubStateAt >= fallbackMs) {
                lastHubStateAt = now;
                void pullHubState(true);
                poll(true);
            }
            if (open)
                lastLiveRefreshAt = now;
            return;
        }
        const anyCooldown = hasActiveCooldown(now);
        if (anyCooldown || cooldownActiveLast) {
            renderBadge();
            if (open)
                renderPopover();
        }
        cooldownActiveLast = anyCooldown;
        if (open) {
            lastLiveRefreshAt = now;
            void pullHubState(true);
            poll(true);
            return;
        }
        if (now - lastLiveRefreshAt >= LIVE_REFRESH_CLOSED_MS) {
            lastLiveRefreshAt = now;
            void pullHubState(true);
            poll(true);
        }
    }, LIVE_REFRESH_OPEN_MS);
    /* ------------------------------ overlays ------------------------------ */
    function dumpOverlays() {
        try {
            const composer = findComposer();
            const composerRect = composer?.getBoundingClientRect() ?? null;
            const vw = win.innerWidth;
            const vh = win.innerHeight;
            const badgeRect = badge?.getBoundingClientRect() ?? null;
            const overlays = [];
            for (const el of Array.from(doc.querySelectorAll('body *'))) {
                const cs = getComputedStyleFn(el);
                if (cs.display === 'none' || cs.visibility === 'hidden')
                    continue;
                if (cs.position !== 'fixed' && cs.position !== 'absolute')
                    continue;
                const rect = el.getBoundingClientRect();
                if (rect.width < 40 || rect.height < 16)
                    continue;
                const z = parseInt(cs.zIndex || '0', 10);
                const cls = typeof el.className === 'string' ? el.className.slice(0, 160) : '';
                overlays.push({
                    tag: el.tagName.toLowerCase(),
                    id: el.id || undefined,
                    role: el.getAttribute('role') || undefined,
                    cls,
                    position: cs.position,
                    zIndex: z,
                    rect: {
                        top: Math.round(rect.top),
                        left: Math.round(rect.left),
                        width: Math.round(rect.width),
                        height: Math.round(rect.height),
                        bottom: Math.round(rect.bottom),
                        right: Math.round(rect.right),
                    },
                });
            }
            overlays.sort((a, b) => b.zIndex - a.zIndex);
            ipc.send('deepseek:overlays-result', JSON.stringify({
                at: nowFn(),
                viewport: { vw, vh },
                composer: composerRect
                    ? {
                        top: Math.round(composerRect.top),
                        left: Math.round(composerRect.left),
                        width: Math.round(composerRect.width),
                        height: Math.round(composerRect.height),
                        bottom: Math.round(composerRect.bottom),
                    }
                    : null,
                badge: badgeRect
                    ? {
                        top: Math.round(badgeRect.top),
                        left: Math.round(badgeRect.left),
                        width: Math.round(badgeRect.width),
                        height: Math.round(badgeRect.height),
                        bottom: Math.round(badgeRect.bottom),
                    }
                    : null,
                count: overlays.length,
                overlays,
            }));
        }
        catch (error) {
            ipc.send('deepseek:overlays-result', JSON.stringify({ error: String(error) }));
        }
    }
    /* ------------------------------ lifecycle ----------------------------- */
    // Initial paint: legacy stats path always; hub state is fetched once and
    // then kept fresh by pushes plus the 1s live refresh loop.
    sessionBinder = (0, sessionBinding_1.createSessionBinder)({
        window: win,
        document: doc,
        isPaused: () => !windowFocused,
        onSessionChange: (resolved) => {
            if (activeSessionId === resolved.sessionId)
                return;
            activeSessionId = resolved.sessionId;
            lowPrivacyStatus = '';
            if (hudScopeMode === 'session') {
                void pullHubState(false);
            }
            renderPopover();
        },
    });
    sessionBinder.start();
    activeSessionId = sessionBinder.getCurrent().sessionId;
    poll();
    void pullHubState();
    const destroy = () => {
        stopped = true;
        clearFreeAuthCountdown();
        freeAuthDismissedSessionId = null;
        freeAuthAutoOpenKey = '';
        openPopoverImpl = null;
        capsuleLiveDriver?.destroy();
        capsuleLiveDriver = null;
        inlineSubagentView?.destroy();
        inlineSubagentView = null;
        sidebarSubagentMirror?.destroy();
        sidebarSubagentMirror = null;
        subagentDetailPane?.destroy();
        subagentDetailPane = null;
        sessionBinder?.stop();
        sessionBinder = null;
        unsubscribeLiveDelta();
        if (liveRefreshTimer)
            clearInterval(liveRefreshTimer);
        liveRefreshTimer = undefined;
        if (flashTimer)
            clearTimeout(flashTimer);
        flashTimer = undefined;
        if (wbLoginStatusTimer)
            clearTimeout(wbLoginStatusTimer);
        wbLoginStatusTimer = undefined;
        for (const timerKey of Object.keys(wbLoginTimers)) {
            const timer = wbLoginTimers[timerKey];
            if (timer)
                clearTimeout(timer);
        }
        wbLoginTimers = {};
        wbLoginStatusBySource = {};
        wbLoginPendingEditionBySource = {};
        wbLoginStatus = null;
        wbLoginStatusKind = null;
        wbLoginPendingEdition = null;
        wbLoginModalOpen = false;
        wbModelDropdownOpen = false;
        wbEditingModelId = null;
        workbuddySnapshot = null;
        workbuddySnapshots = {};
        if (observerTimer)
            clearTimeout(observerTimer);
        observerTimer = undefined;
        if (themeTimer)
            clearTimeout(themeTimer);
        themeTimer = undefined;
        if (trackerTimer)
            clearInterval(trackerTimer);
        trackerTimer = undefined;
        try {
            rootAbort?.abort();
        }
        catch {
            /* ignore abort errors */
        }
        rootAbort = null;
        ipc.removeListener?.('hub:state', onStatePush);
        ipc.removeListener?.('hub:flash', onFlashPush);
        ipc.removeListener?.('deepseek:dump-overlays', dumpOverlays);
        removeBadge();
        snapshot = null;
        latestStats = null;
        flashEvent = null;
        lastLiveDeltaRevision = 0;
        capsuleCache = null;
        mountedShell = null;
        lastPopoverStructureSig = '';
        liveMotionAttachDirty = false;
        clearPopoverLeafCaches();
        invalidateSnapshotDerivedCaches();
        revisionedHub = false;
        lastHubStateAt = 0;
        lastResumeRefreshAt = 0;
        lastRenderKey = '';
        lastThemeSampleKey = '';
        currentTheme = 'light';
        firstSeen = 0;
        lastRequestKey = '';
        lastAutoRefresh = 0;
        cooldownActiveLast = false;
    };
    rootAbort = AbortControllerCtor ? new AbortControllerCtor() : null;
    if (rootAbort) {
        win.addEventListener('pagehide', destroy, { once: true, signal: rootAbort.signal });
    }
    else {
        win.addEventListener('pagehide', destroy, { once: true });
    }
    return {
        setStats: (stats) => render(stats),
        setSnapshot,
        flash,
        loadSubagentConfig,
        poll,
        destroy,
        get badge() {
            return badge;
        },
        get popover() {
            return popover;
        },
        get diagnostics() {
            return {
                positionBadgeCalls,
                renderBadgeCalls,
                renderPopoverCalls,
                iconUrls: iconHydrator.urls.size,
                iconAttempted: iconHydrator.attemptedCount,
                iconInFlight: iconHydrator.inFlightCount,
                liveDeltaApplied,
                leafWrites,
                popoverHtmlBuilds,
                animationFrames: liveMotion ? liveMotion.diagnostics.framesRendered : lastAnimationFrames,
                animationPausedReason: liveMotion
                    ? liveMotion.diagnostics.pausedReason
                    : lastLiveMotionPausedReason,
            };
        },
    };
}
function patchMountedKeystone(oldEl, freshEl) {
    const nextClass = freshEl.getAttribute('class') || '';
    if ((oldEl.getAttribute('class') || '') !== nextClass) {
        oldEl.setAttribute('class', nextClass);
    }
    for (const attr of [
        'data-running',
        'data-locked',
        'data-anomaly',
        'data-phase',
        'data-concurrency',
    ]) {
        const value = freshEl.getAttribute(attr);
        if (value === null) {
            if (oldEl.hasAttribute(attr))
                oldEl.removeAttribute(attr);
        }
        else if (oldEl.getAttribute(attr) !== value) {
            oldEl.setAttribute(attr, value);
        }
    }
    const oldDots = oldEl.querySelector('.hub-dots');
    const freshDots = freshEl.querySelector('.hub-dots');
    if (freshDots) {
        if (!oldDots) {
            const mount = oldEl.querySelector('.agy-hub-keystone-shape') ||
                oldEl.querySelector('.orb-core') ||
                oldEl;
            mount.appendChild(freshDots);
        }
        else {
            const nextCount = freshDots.getAttribute('data-count') || '';
            if (oldDots.getAttribute('data-count') !== nextCount ||
                oldDots.childElementCount !== freshDots.childElementCount) {
                oldDots.setAttribute('data-count', nextCount);
                oldDots.innerHTML = freshDots.innerHTML;
            }
        }
    }
    else if (oldDots) {
        oldDots.remove();
    }
    const oldPill = oldEl.querySelector('.agy-hub-err-pill');
    const freshPill = freshEl.querySelector('.agy-hub-err-pill');
    if (freshPill) {
        if (!oldPill) {
            oldEl.appendChild(freshPill);
        }
        else if (oldPill.outerHTML !== freshPill.outerHTML) {
            oldPill.replaceWith(freshPill);
        }
    }
    else if (oldPill) {
        oldPill.remove();
    }
    const oldGlyph = oldEl.querySelector('.hub-glyph');
    const freshGlyph = freshEl.querySelector('.hub-glyph');
    if (oldGlyph && freshGlyph) {
        const oldSrc = oldGlyph.querySelector('img.agy-hub-icon-img')?.getAttribute('src') || '';
        const freshSrc = freshGlyph.querySelector('img.agy-hub-icon-img')?.getAttribute('src') || '';
        if (oldSrc !== freshSrc) {
            oldGlyph.innerHTML = freshGlyph.innerHTML;
        }
    }
}
function stableClassSignature(el) {
    const raw = el.getAttribute('class') || '';
    const out = [];
    for (const token of raw.split(/\s+/)) {
        if (!token)
            continue;
        if (token === 'agy-hub-active' ||
            token === 'agy-hub-cooldown' ||
            token === 'agy-hub-open' ||
            token === 'agy-hub-done') {
            continue;
        }
        const idx = token.indexOf('--');
        const base = idx > 0 ? token.slice(0, idx) : token;
        if (!out.includes(base))
            out.push(base);
    }
    out.sort();
    return out.join('.');
}
function elementMatchKey(el) {
    const tag = el.tagName;
    const id = el.getAttribute('id');
    if (id)
        return `${tag}#${id}`;
    const control = el.getAttribute('data-agy-hub-control');
    if (control) {
        const input = el.getAttribute('data-agy-hub-input') ?? '';
        const value = el.getAttribute('data-agy-hub-value') ?? '';
        const provider = el.getAttribute('data-agy-hub-provider') ?? '';
        const providerId = el.getAttribute('data-agy-hub-provider-id') ?? '';
        const source = el.getAttribute('data-agy-hub-source-id') ?? '';
        const edition = el.getAttribute('data-agy-hub-edition') ?? '';
        return `${tag}|c:${control}|i:${input}|v:${value}|p:${provider}|pid:${providerId}|s:${source}|e:${edition}`;
    }
    const input = el.getAttribute('data-agy-hub-input');
    if (input)
        return `${tag}|i:${input}|p:${el.getAttribute('data-agy-hub-provider') ?? ''}|s:${el.getAttribute('data-agy-hub-source-id') ?? ''}`;
    const legacy = el.getAttribute('data-agy-ds-control');
    if (legacy)
        return `${tag}|ds:${legacy}`;
    const modelId = el.getAttribute('data-agy-wb-model-id');
    if (modelId)
        return `${tag}|wm:${modelId}|s:${el.getAttribute('data-agy-hub-source-id') ?? ''}`;
    const card = el.getAttribute('data-agy-hub-card');
    if (card)
        return `${tag}|card:${card}`;
    const loginModal = el.getAttribute('data-agy-wb-login-modal');
    if (loginModal)
        return `${tag}|wlm:${loginModal}`;
    const iconId = el.getAttribute('data-agy-icon-id');
    if (iconId) {
        return `${tag}|icon:${iconId}|${el.getAttribute('data-agy-icon-endpoint') ?? ''}`;
    }
    if (tag === 'LABEL') {
        const field = el.querySelector('[data-agy-hub-input], [data-agy-hub-control], [data-agy-ds-control]');
        if (field)
            return `LABEL|field:${elementMatchKey(field)}`;
    }
    const provider = el.getAttribute('data-agy-hub-provider');
    const cls = stableClassSignature(el);
    if (provider || cls)
        return `${tag}|p:${provider ?? ''}|cls:${cls}`;
    return tag;
}
function canMatchDomNodes(oldNode, freshNode) {
    if (oldNode.nodeType !== freshNode.nodeType)
        return false;
    if (oldNode.nodeType === 3 || oldNode.nodeType === 8)
        return true;
    if (oldNode.nodeType !== 1)
        return false;
    const oldEl = oldNode;
    const freshEl = freshNode;
    if (oldEl.tagName !== freshEl.tagName)
        return false;
    return elementMatchKey(oldEl) === elementMatchKey(freshEl);
}
function syncAttributesFromFresh(oldEl, freshEl) {
    const isInputLike = oldEl.tagName === 'INPUT' || oldEl.tagName === 'TEXTAREA';
    const isDetails = oldEl.tagName === 'DETAILS';
    for (const attr of Array.from(freshEl.attributes)) {
        const name = attr.name;
        if (isInputLike && name === 'value')
            continue;
        if (oldEl.getAttribute(name) !== attr.value)
            oldEl.setAttribute(name, attr.value);
    }
    for (const attr of Array.from(oldEl.attributes)) {
        const name = attr.name;
        if (isInputLike && name === 'value')
            continue;
        if (isDetails && name === 'open' && !freshEl.hasAttribute('open'))
            continue;
        if (!freshEl.hasAttribute(name))
            oldEl.removeAttribute(name);
    }
}
function patchInputElement(oldEl, freshEl, isActive, resetDirty) {
    const oldAttr = oldEl.getAttribute('value');
    const freshAttr = freshEl.getAttribute('value');
    const oldProp = oldEl.value;
    syncAttributesFromFresh(oldEl, freshEl);
    const type = (freshEl.getAttribute('type') || oldEl.getAttribute('type') || 'text').toLowerCase();
    if (type === 'checkbox' || type === 'radio') {
        if (freshAttr === null) {
            if (oldAttr !== null)
                oldEl.removeAttribute('value');
        }
        else if (oldAttr !== freshAttr) {
            oldEl.setAttribute('value', freshAttr);
        }
        const freshChecked = freshEl.hasAttribute('checked');
        if (!isActive && oldEl.checked !== freshChecked)
            oldEl.checked = freshChecked;
        return;
    }
    if (freshAttr === null) {
        if (oldAttr !== null)
            oldEl.removeAttribute('value');
    }
    else if (oldAttr !== freshAttr) {
        oldEl.setAttribute('value', freshAttr);
    }
    if (isActive)
        return;
    if (resetDirty) {
        const nextValue = freshAttr ?? '';
        if (oldEl.value !== nextValue)
            oldEl.value = nextValue;
        return;
    }
    if ((freshAttr ?? '') !== (oldAttr ?? '') && oldProp === (oldAttr ?? '')) {
        oldEl.value = freshAttr ?? '';
    }
}
function patchDomNode(oldNode, freshNode, activeEl, resetUnfocusedInputs) {
    if (oldNode.nodeType === 3 || oldNode.nodeType === 8) {
        if (oldNode.nodeValue !== freshNode.nodeValue)
            oldNode.nodeValue = freshNode.nodeValue;
        return;
    }
    if (oldNode.nodeType !== 1 || freshNode.nodeType !== 1)
        return;
    const oldEl = oldNode;
    const freshEl = freshNode;
    const tag = oldEl.tagName;
    if (tag === 'INPUT') {
        patchInputElement(oldEl, freshEl, activeEl === oldEl, resetUnfocusedInputs);
        return;
    }
    if (tag === 'TEXTAREA') {
        const oldArea = oldEl;
        const freshArea = freshEl;
        const oldProp = oldArea.value;
        const oldDefault = oldArea.textContent ?? '';
        const freshDefault = freshArea.textContent ?? '';
        syncAttributesFromFresh(oldEl, freshEl);
        morphChildren(oldEl, freshEl, activeEl, resetUnfocusedInputs);
        if (activeEl !== oldEl) {
            if (resetUnfocusedInputs) {
                if (oldArea.value !== freshDefault)
                    oldArea.value = freshDefault;
            }
            else if (freshDefault !== oldDefault && oldProp === oldDefault) {
                oldArea.value = freshDefault;
            }
        }
        return;
    }
    if (tag === 'SELECT') {
        const oldSelect = oldEl;
        const freshSelect = freshEl;
        const isActive = activeEl === oldEl;
        const prevValue = oldSelect.value;
        syncAttributesFromFresh(oldEl, freshEl);
        morphChildren(oldEl, freshEl, activeEl, resetUnfocusedInputs);
        if (isActive) {
            if (oldSelect.value !== prevValue)
                oldSelect.value = prevValue;
            return;
        }
        const freshOptions = Array.from(freshSelect.querySelectorAll('option'));
        const selected = freshOptions.find((option) => option.hasAttribute('selected')) || freshOptions[0];
        const desired = selected ? selected.getAttribute('value') ?? selected.textContent ?? '' : '';
        if (oldSelect.value !== desired)
            oldSelect.value = desired;
        return;
    }
    if (tag === 'DETAILS') {
        const wasOpen = oldEl.open;
        syncAttributesFromFresh(oldEl, freshEl);
        morphChildren(oldEl, freshEl, activeEl, resetUnfocusedInputs);
        if (wasOpen && !freshEl.hasAttribute('open'))
            oldEl.open = true;
        return;
    }
    syncAttributesFromFresh(oldEl, freshEl);
    morphChildren(oldEl, freshEl, activeEl, resetUnfocusedInputs);
}
function morphChildren(oldParent, freshParent, activeEl, resetUnfocusedInputs = false) {
    const oldChildren = Array.from(oldParent.childNodes);
    const freshChildren = Array.from(freshParent.childNodes);
    const used = new Array(oldChildren.length).fill(false);
    const desired = [];
    for (let index = 0; index < freshChildren.length; index++) {
        const freshNode = freshChildren[index];
        let matchIndex = -1;
        if (index < oldChildren.length &&
            !used[index] &&
            canMatchDomNodes(oldChildren[index], freshNode)) {
            matchIndex = index;
        }
        else {
            for (let candidate = 0; candidate < oldChildren.length; candidate++) {
                if (used[candidate])
                    continue;
                if (canMatchDomNodes(oldChildren[candidate], freshNode)) {
                    matchIndex = candidate;
                    break;
                }
            }
        }
        if (matchIndex !== -1) {
            used[matchIndex] = true;
            patchDomNode(oldChildren[matchIndex], freshNode, activeEl, resetUnfocusedInputs);
            desired.push(oldChildren[matchIndex]);
        }
        else {
            desired.push(freshNode);
        }
    }
    for (let index = 0; index < oldChildren.length; index++) {
        if (!used[index])
            oldParent.removeChild(oldChildren[index]);
    }
    const desiredSet = new Set(desired);
    for (const child of Array.from(oldParent.childNodes)) {
        if (!desiredSet.has(child))
            oldParent.removeChild(child);
    }
    let next = oldParent.firstChild;
    for (const node of desired) {
        if (node === next) {
            next = next.nextSibling;
        }
        else {
            oldParent.insertBefore(node, next);
        }
    }
    while (next) {
        const after = next.nextSibling;
        oldParent.removeChild(next);
        next = after;
    }
}
function patchMountedDock(existingDock, existingKeystone, freshDock, freshKeystone, activeEl) {
    syncAttributesFromFresh(existingDock, freshDock);
    patchMountedKeystone(existingKeystone, freshKeystone);
    const pools = new Map();
    for (const child of Array.from(existingDock.children)) {
        if (child === existingKeystone)
            continue;
        const childEl = child;
        const key = elementMatchKey(childEl);
        const list = pools.get(key);
        if (list)
            list.push(childEl);
        else
            pools.set(key, [childEl]);
    }
    const desired = [existingKeystone];
    for (const freshChild of Array.from(freshDock.children)) {
        if (freshChild === freshKeystone)
            continue;
        const key = elementMatchKey(freshChild);
        const pool = pools.get(key);
        const match = pool && pool.length > 0 ? pool.shift() : null;
        if (match && match.tagName === freshChild.tagName) {
            patchDomNode(match, freshChild, activeEl, false);
            desired.push(match);
        }
        else {
            desired.push(freshChild);
        }
    }
    const desiredSet = new Set(desired);
    for (const child of Array.from(existingDock.childNodes)) {
        if (!desiredSet.has(child))
            existingDock.removeChild(child);
    }
    let next = existingDock.firstChild;
    for (const node of desired) {
        if (node === next) {
            next = next.nextSibling;
        }
        else {
            existingDock.insertBefore(node, next);
        }
    }
    while (next) {
        const after = next.nextSibling;
        existingDock.removeChild(next);
        next = after;
    }
}
//# sourceMappingURL=floatingHub.js.map