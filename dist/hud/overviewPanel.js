"use strict";
/**
 * Contract UI v1 §1.1–1.3 / §2 — redesigned Overview panel.
 * Contract UI v2 §5 — compact Global Analytics launcher card.
 *
 * Pure string renderer (no DOM access). Only relative imports allowed.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.CAPSULE_METRIC_OPTIONS = exports.ARCHITECTURE_MODE_OPTIONS = exports.METRIC_RANGE_OPTIONS = void 0;
exports.activeRoutingTier = activeRoutingTier;
exports.renderRoutingStrip = renderRoutingStrip;
exports.activeRoutingMode = activeRoutingMode;
exports.renderRoutingModeToggle = renderRoutingModeToggle;
exports.normalizeMetricRange = normalizeMetricRange;
exports.renderMetricRangeSlider = renderMetricRangeSlider;
exports.renderMetricsCard = renderMetricsCard;
exports.activeArchitectureState = activeArchitectureState;
exports.renderSoloShortcut = renderSoloShortcut;
exports.renderCustomArchitectureEditor = renderCustomArchitectureEditor;
exports.renderPeerReviewRow = renderPeerReviewRow;
exports.renderArchitectureBar = renderArchitectureBar;
exports.renderMainAgentStatus = renderMainAgentStatus;
exports.renderOverviewHeader = renderOverviewHeader;
exports.formatTokenSpeed = formatTokenSpeed;
exports.mergeProviderPriorityOrder = mergeProviderPriorityOrder;
exports.normalizeCapsuleMetric = normalizeCapsuleMetric;
exports.renderOverviewPanel = renderOverviewPanel;
exports.renderProviderContextMenu = renderProviderContextMenu;
const types_1 = require("./types");
const sourceDock_1 = require("./sourceDock");
const taskDrawer_1 = require("./taskDrawer");
const pricingFormat_1 = require("./pricingFormat");
const CATEGORY_LABELS = {
    official: 'Official API',
    cli: 'Agent CLI',
    relay: 'Relays',
    local: 'Local Models',
};
function toIconMap(iconUrls) {
    if (!iconUrls)
        return undefined;
    if (iconUrls instanceof Map)
        return iconUrls;
    const map = new Map();
    for (const [k, v] of Object.entries(iconUrls)) {
        if (typeof v === 'string' && v)
            map.set(k, v);
    }
    return map;
}
function iconMap(deps) {
    return toIconMap(deps.iconUrls);
}
function categoryOf(provider) {
    if (provider.category)
        return provider.category;
    if (provider.driver === 'cli_subagent')
        return 'cli';
    if (provider.endpoint)
        return 'relay';
    return 'official';
}
const ROUTING_TIER_OPTIONS = [
    { id: 'free_first', label: 'Free First' },
    { id: 'cheap_workhorse', label: 'Workhorse' },
];
function normalizeRoutingTierTarget(raw) {
    const target = String(raw ?? '').trim().toLowerCase();
    if (!target)
        return null;
    const normalized = target.startsWith('tier:') ? target.slice('tier:'.length) : target;
    if (normalized === 'free_first')
        return 'free_first';
    if (normalized === 'cheap_workhorse' || normalized === 'workbuddy_cli')
        return 'cheap_workhorse';
    return null;
}
/** Resolve the active routing tier (legacy `workbuddy_cli` maps to `cheap_workhorse`). */
function activeRoutingTier(snapshot) {
    const routing = snapshot?.state?.routing;
    if (!routing)
        return null;
    if (routing.allowAgentPickEngine === true)
        return null;
    return normalizeRoutingTierTarget(routing.lockedTarget);
}
/** Contract UI v3.3 §3.1 — 2-state sliding routing tier toggle (`Free First` ⇄ `Workhorse`). */
function renderRoutingStrip(snapshot) {
    const routing = snapshot?.state?.routing;
    const active = activeRoutingTier(snapshot);
    const unlocked = routing
        ? typeof routing.allowAgentPickEngine === 'boolean'
            ? routing.allowAgentPickEngine
            : !routing.lockedTarget ||
                ['auto', 'unlock', 'none'].includes(String(routing.lockedTarget).trim().toLowerCase())
        : true;
    const rawTarget = unlocked ? '' : String(routing?.lockedTarget ?? '').trim();
    const normalizedRaw = rawTarget.toLowerCase().replace(/^tier:/, '');
    const lockedTarget = rawTarget && normalizedRaw !== 'auto' && normalizeRoutingTierTarget(rawTarget) === null ? rawTarget : '';
    const options = ROUTING_TIER_OPTIONS.map((tier) => {
        const isActive = tier.id === active;
        return (`<button type="button" class="agy-hub-tier-option${isActive ? ' agy-hub-active' : ''}" ` +
            `data-agy-hub-control="tier" data-agy-hub-value="${(0, types_1.esc)(tier.id)}" ` +
            `aria-pressed="${isActive ? 'true' : 'false'}">${(0, types_1.esc)(tier.label)}</button>`);
    }).join('');
    const thumbTransform = active === 'cheap_workhorse' ? 'transform:translateX(100%)' : 'transform:translateX(0)';
    const thumbStyle = active === null ? `${thumbTransform};opacity:0` : thumbTransform;
    const lockedNote = lockedTarget
        ? `<span class="agy-hub-tier-locked-note" title="Locked routing target">Locked: ${(0, types_1.esc)(lockedTarget)}</span>` +
            `<button type="button" class="agy-hub-tier-unlock" data-agy-hub-control="routing-unlock" title="Switch routing back to Agent Auto">Unlock</button>`
        : '';
    return (`<div class="agy-hub-routing-strip">` +
        `<div class="agy-hub-tier-toggle" role="group" aria-label="Routing Tier" data-agy-active-tier="${active ?? 'none'}"` +
        `${lockedTarget ? ` data-agy-locked-target="${(0, types_1.esc)(lockedTarget)}"` : ''}>` +
        `<span class="agy-hub-tier-thumb" style="${thumbStyle}" aria-hidden="true"></span>` +
        options +
        `</div>` +
        lockedNote +
        `</div>`);
}
/** Resolve the active routing mode (`locked` vs `auto`) from hub state. */
function activeRoutingMode(snapshot) {
    const routing = snapshot?.state?.routing;
    if (!routing)
        return 'auto';
    if (typeof routing.allowAgentPickEngine === 'boolean') {
        return routing.allowAgentPickEngine ? 'auto' : 'locked';
    }
    const target = String(routing.lockedTarget || '').trim().toLowerCase();
    const isUnlocked = !target || target === 'auto' || target === 'unlock' || target === 'none';
    return isUnlocked ? 'auto' : 'locked';
}
/** Contract UI v3.5 §2.5 — 2-state sliding routing mode toggle (`Locked` ⇄ `Agent Auto`). */
function renderRoutingModeToggle(snapshot) {
    const mode = activeRoutingMode(snapshot);
    const options = [
        { id: 'locked', label: 'Locked' },
        { id: 'auto', label: 'Agent Auto' },
    ]
        .map((opt) => {
        const isActive = opt.id === mode;
        return (`<button type="button" class="agy-hub-mode-option${isActive ? ' agy-hub-active' : ''}" ` +
            `data-agy-hub-control="routing-mode" data-agy-hub-value="${opt.id}" ` +
            `aria-pressed="${isActive ? 'true' : 'false'}">${opt.label}</button>`);
    })
        .join('');
    return (`<div class="agy-hub-routing-mode" role="group" aria-label="Routing Mode" data-agy-active-mode="${mode}">` +
        `<span class="agy-hub-mode-thumb" style="transform:translateX(${mode === 'auto' ? '100%' : '0'})" aria-hidden="true"></span>` +
        options +
        `</div>`);
}
function activeCount(activities) {
    return activities.filter((a) => a.status === 'running' || a.status === 'waiting').length;
}
/** Contract UI v3.4 §3.2 — 4-stop cumulative metrics ranges. */
exports.METRIC_RANGE_OPTIONS = [
    { id: 'today', label: 'Today' },
    { id: 'yesterday', label: 'Yesterday' },
    { id: '7d', label: '7D' },
    { id: '30d', label: '30D' },
];
function normalizeMetricRange(value) {
    if (value === 'yesterday' || value === '7d' || value === '30d')
        return value;
    return 'today';
}
/** Contract UI v3.4 §3.2 — 4-stop sliding range toggle (`Today` | `Yesterday` | `7D` | `30D`). */
function renderMetricRangeSlider(active) {
    const range = normalizeMetricRange(active);
    const idx = Math.max(0, exports.METRIC_RANGE_OPTIONS.findIndex((r) => r.id === range));
    const options = exports.METRIC_RANGE_OPTIONS.map((r) => {
        const isActive = r.id === range;
        return (`<button type="button" class="agy-hub-range-option${isActive ? ' agy-hub-active' : ''}" ` +
            `data-agy-hub-control="metric-range" data-agy-hub-value="${(0, types_1.esc)(r.id)}" ` +
            `aria-pressed="${isActive ? 'true' : 'false'}">${(0, types_1.esc)(r.label)}</button>`);
    }).join('');
    return (`<div class="agy-hub-range-toggle" role="group" aria-label="Metrics Range" data-agy-active-range="${(0, types_1.esc)(range)}">` +
        `<span class="agy-hub-range-thumb" style="transform:translateX(${idx * 100}%)" aria-hidden="true"></span>` +
        options +
        `</div>`);
}
/** Contract UI v3.4 §3.2 — unified range-slider metrics card with integrated Open Analytics. */
function renderMetricsCard(opts) {
    const range = normalizeMetricRange(opts.activeRange);
    const expanded = opts.expanded === true;
    const scope = opts.scope === 'overview' ? 'overview' : 'provider';
    const providerId = opts.providerId || scope;
    const runSub = opts.runSub
        ? `<span class="agy-hub-tile-sub">${(0, types_1.esc)(opts.runSub)}</span>`
        : '';
    return (`<div class="agy-hub-card agy-hub-metrics-card" data-agy-metrics-scope="${(0, types_1.esc)(scope)}" data-agy-metric-range="${(0, types_1.esc)(range)}">` +
        renderMetricRangeSlider(range) +
        `<div class="agy-hub-tile-grid agy-hub-tile-grid--3" data-agy-provider-metrics="${(0, types_1.esc)(providerId)}">` +
        `<div class="agy-hub-tile agy-hub-tile--run"><span class="agy-hub-tile-label">This Run</span>` +
        `<span class="agy-hub-tile-value agy-hub-tabular">${(0, types_1.esc)((0, types_1.formatTokens)(opts.runTokens))}</span>` +
        runSub +
        `</div>` +
        `<div class="agy-hub-tile agy-hub-tile--tokens"><span class="agy-hub-tile-label">Tokens</span>` +
        `<span class="agy-hub-tile-value agy-hub-tabular">${(0, types_1.esc)((0, types_1.formatTokens)(opts.tokens))}</span>` +
        `</div>` +
        `<div class="agy-hub-tile agy-hub-tile--spent"><span class="agy-hub-tile-label">Spent</span>` +
        `<span class="agy-hub-tile-value agy-hub-tabular">${(0, types_1.esc)(opts.spendLabel || '\u2014')}</span>` +
        `</div>` +
        `</div>` +
        `<div class="agy-hub-metrics-actions">` +
        `<button type="button" class="agy-hub-btn agy-hub-btn--sm agy-hub-analytics-open-btn${expanded ? ' agy-hub-active' : ''}" data-agy-hub-control="toggle-stats">${expanded ? 'Close Analytics' : 'Open Analytics \u2197'}</button>` +
        `</div>` +
        `</div>`);
}
exports.ARCHITECTURE_MODE_OPTIONS = [
    { id: 'solo', label: 'Solo', hint: 'Main agent only \u2014 no subagent dispatch' },
    { id: 'demiurge', label: 'Demiurge', hint: 'Subagents as isolated tools; no peer chatter' },
    { id: 'orchestrator', label: 'Orchestrator', hint: 'Planned DAG with parallel workers' },
    { id: 'boss', label: 'BOSS', hint: 'Dispatch and verify only' },
    { id: 'custom', label: 'Custom', hint: 'User-defined structured rules' },
];
function activeArchitectureState(snapshot) {
    const arch = snapshot?.state?.architecture;
    const mode = (0, types_1.normalizeHudArchitectureMode)(arch?.mode);
    const prevRaw = arch?.previousNonSoloMode;
    const previousNonSoloMode = prevRaw === 'demiurge' || prevRaw === 'orchestrator' || prevRaw === 'boss' || prevRaw === 'custom'
        ? prevRaw
        : mode === 'solo'
            ? 'demiurge'
            : undefined;
    return {
        mode,
        ...(previousNonSoloMode ? { previousNonSoloMode } : {}),
        customRule: (0, types_1.normalizeHudCustomRule)(arch?.customRule, (0, types_1.createDefaultHudCustomRule)()),
    };
}
function architectureLabel(mode) {
    return exports.ARCHITECTURE_MODE_OPTIONS.find((option) => option.id === mode)?.label ?? 'Demiurge';
}
/** REQ-005 \u2014 prominent Solo shortcut: switches to Solo and one-click restores the previous non-solo mode. */
function renderSoloShortcut(snapshot) {
    const arch = activeArchitectureState(snapshot);
    const isSolo = arch.mode === 'solo';
    const restoreMode = arch.previousNonSoloMode ?? 'demiurge';
    const restoreLabel = architectureLabel(restoreMode);
    const label = isSolo ? `Solo \u00b7 Restore ${restoreLabel}` : 'Solo';
    const title = isSolo
        ? `Restore ${restoreLabel} architecture`
        : 'Switch to Solo mode (subagent dispatch disabled)';
    return (`<button type="button" class="agy-hub-solo-btn${isSolo ? ' agy-hub-solo-btn--active' : ''}" ` +
        `data-agy-hub-control="toggle-solo" data-agy-hub-value="${isSolo ? 'restore' : 'solo'}" ` +
        `aria-pressed="${isSolo ? 'true' : 'false'}" title="${(0, types_1.esc)(title)}">${(0, types_1.esc)(label)}</button>`);
}
/** REQ-022 \u2014 collapsed structured Custom architecture rule editor. */
function renderCustomArchitectureEditor(snapshot, mode) {
    const arch = activeArchitectureState(snapshot);
    const activeMode = mode ?? arch.mode;
    const rule = arch.customRule;
    return (`<details class="agy-hub-arch-custom" data-agy-hub-arch-custom="${(0, types_1.esc)(activeMode)}"${activeMode === 'custom' ? ' open' : ''}>` +
        `<summary>Custom Rule</summary>` +
        `<div class="agy-hub-arch-custom-body">` +
        `<label class="agy-hub-arch-check"><input type="checkbox" data-agy-hub-input="arch-allow-subagents"${rule.allowSubagents ? ' checked' : ''}> Allow subagents</label>` +
        `<label class="agy-hub-arch-check"><input type="checkbox" data-agy-hub-input="arch-allow-dag"${rule.allowDagOrchestrator ? ' checked' : ''}> Allow DAG orchestration</label>` +
        `<label class="agy-hub-arch-check"><input type="checkbox" data-agy-hub-input="arch-blind-main"${rule.blindMainAgent ? ' checked' : ''}> Blind main agent (manifests only)</label>` +
        `<label class="agy-hub-arch-field"><span>Max subagent turns</span><input type="number" min="1" max="100" data-agy-hub-input="arch-max-turns" value="${rule.maxSubagentTurns ?? ''}" placeholder="default"></label>` +
        `<label class="agy-hub-arch-field"><span>Allowed tiers (comma separated)</span><input type="text" data-agy-hub-input="arch-allowed-tiers" value="${(0, types_1.esc)((rule.allowedTiers ?? []).join(', '))}" placeholder="tier_fast, tier_standard"></label>` +
        `<label class="agy-hub-arch-field"><span>Custom prompt snippet</span><textarea data-agy-hub-input="arch-prompt-snippet" rows="2" maxlength="2000" placeholder="Optional instruction appended to dispatch prompts">${(0, types_1.esc)(rule.customPromptSnippet ?? '')}</textarea></label>` +
        `<button type="button" class="agy-hub-btn agy-hub-btn--sm" data-agy-hub-control="arch-custom-save">Save Custom Rule</button>` +
        `</div>` +
        `</details>`);
}
/** REQ-023 \u2014 bounded peer-review toggle; disabled/greyed while Solo is active. */
function renderPeerReviewRow(snapshot) {
    const arch = activeArchitectureState(snapshot);
    const policy = (0, types_1.normalizeHudPeerReviewPolicy)(snapshot?.state?.peerReview);
    const disabled = arch.mode === 'solo';
    const on = policy.enabled && !disabled;
    return (`<div class="agy-hub-peer-review" data-agy-peer-review="${policy.enabled ? 'on' : 'off'}" data-agy-peer-review-disabled="${disabled ? 'true' : 'false'}">` +
        `<div class="agy-hub-pr-main">` +
        `<span class="agy-hub-pr-label">Peer Review</span>` +
        `<span class="agy-hub-pr-meta">${policy.maxRounds} round${policy.maxRounds === 1 ? '' : 's'} \u00b7 \u2264$${policy.maxReviewCostUsd.toFixed(2)}</span>` +
        `<span class="agy-hub-head-spacer"></span>` +
        `<button type="button" role="switch" class="agy-hub-pr-switch${on ? ' agy-hub-on' : ''}" ` +
        `data-agy-hub-control="peer-review-toggle" data-agy-hub-value="${policy.enabled ? '0' : '1'}" ` +
        `aria-checked="${on ? 'true' : 'false'}" aria-label="Peer Review"` +
        `${disabled ? ' disabled aria-disabled="true"' : ''} ` +
        `title="${disabled ? 'Disabled in Solo mode' : 'Use another subagent to review and verify (bounded)'}">` +
        `<span class="agy-hub-pr-thumb" aria-hidden="true"></span>` +
        `</button>` +
        `</div>` +
        (disabled
            ? `<div class="agy-hub-pr-hint" data-agy-pr-hint="solo">Disabled in Solo mode \u2014 switch architecture to enable.</div>`
            : '') +
        `</div>`);
}
/** Primary 3 non-solo architecture buttons shown alongside Solo above the stats card. */
const PRIMARY_ARCHITECTURE_MODES = [
    'demiurge',
    'orchestrator',
    'boss',
];
/** REQ-005 / REQ-022 / REQ-023 — compact architecture bar rendered directly above the metrics/stats card. */
function renderArchitectureBar(snapshotOrDeps) {
    const snapshot = snapshotOrDeps && typeof snapshotOrDeps === 'object' && 'snapshot' in snapshotOrDeps
        ? snapshotOrDeps.snapshot
        : snapshotOrDeps;
    const arch = activeArchitectureState(snapshot);
    const primaryModeButtons = PRIMARY_ARCHITECTURE_MODES.map((modeId) => {
        const option = exports.ARCHITECTURE_MODE_OPTIONS.find((item) => item.id === modeId);
        const active = option.id === arch.mode;
        return (`<button type="button" class="agy-hub-arch-mode-btn${active ? ' agy-hub-active' : ''}" ` +
            `data-agy-hub-control="architecture-mode" data-agy-hub-value="${(0, types_1.esc)(option.id)}" ` +
            `aria-pressed="${active ? 'true' : 'false'}" title="${(0, types_1.esc)(option.hint)}">${(0, types_1.esc)(option.label)}</button>`);
    }).join('');
    const customOption = exports.ARCHITECTURE_MODE_OPTIONS.find((item) => item.id === 'custom');
    const customActive = arch.mode === 'custom';
    const customModeButton = `<button type="button" class="agy-hub-arch-mode-btn agy-hub-arch-mode-btn--custom${customActive ? ' agy-hub-active' : ''}" ` +
        `data-agy-hub-control="architecture-mode" data-agy-hub-value="custom" ` +
        `aria-pressed="${customActive ? 'true' : 'false'}" title="${(0, types_1.esc)(customOption.hint)}">${(0, types_1.esc)(customOption.label)}</button>`;
    return (`<section class="agy-hub-card agy-hub-arch-bar" data-agy-arch-bar="true" data-agy-arch-mode="${(0, types_1.esc)(arch.mode)}">` +
        `<div class="agy-hub-arch-primary agy-hub-arch-modes" role="group" aria-label="Main Agent Architecture">` +
        renderSoloShortcut(snapshot) +
        primaryModeButtons +
        `</div>` +
        `<details class="agy-hub-arch-dropdown" data-agy-arch-dropdown="true"${customActive ? ' open' : ''}>` +
        `<summary class="agy-hub-arch-dropdown-summary">` +
        `<span>Architecture &amp; Rules</span>` +
        `<span class="agy-hub-arch-current" data-agy-arch-current="${(0, types_1.esc)(arch.mode)}">${(0, types_1.esc)(architectureLabel(arch.mode))}</span>` +
        `</summary>` +
        `<div class="agy-hub-arch-dropdown-body">` +
        `<div class="agy-hub-arch-dropdown-row">${customModeButton}</div>` +
        renderCustomArchitectureEditor(snapshot, arch.mode) +
        renderPeerReviewRow(snapshot) +
        renderMainAgentStatus(snapshot) +
        `</div>` +
        `</details>` +
        `</section>`);
}
/** REQ-015 MVP2+ — read-only MainAgent status strip (mode, owner, context budget, takeover candidates). */
function renderMainAgentStatus(snapshotOrDeps) {
    const snapshot = snapshotOrDeps && typeof snapshotOrDeps === 'object' && 'snapshot' in snapshotOrDeps
        ? snapshotOrDeps.snapshot
        : snapshotOrDeps;
    const view = snapshot?.mainAgent;
    if (!view || typeof view !== 'object' || !view.state || typeof view.state !== 'object')
        return '';
    const state = view.state;
    const active = state.active ?? { providerId: 'unknown', modelId: 'unknown' };
    const mode = String(state.operatingMode || 'direct');
    const tasksCount = Array.isArray(state.openTasks) ? state.openTasks.length : 0;
    const domains = Array.isArray(state.writeDomains) ? state.writeDomains : [];
    const permissionMode = String(state.permissions?.mode || 'acceptEdits');
    const handoffCount = Number.isFinite(Number(state.handoffCount)) ? Number(state.handoffCount) : 0;
    const compactedTokens = Number.isFinite(Number(state.compactedTokens)) ? Number(state.compactedTokens) : 0;
    const maxTokens = Number.isFinite(Number(state.maxReturnTokens)) ? Number(state.maxReturnTokens) : 0;
    const soloActive = view.soloGuard?.active === true;
    const ownerKey = view.activeOwner || `${active.providerId || 'unknown'}:${active.modelId || 'unknown'}`;
    const candidates = Array.isArray(view.candidates) ? view.candidates : [];
    const chips = candidates.slice(0, 12).map((c) => {
        const status = c.available === true ? 'available' : `unavailable${c.reason ? `:${c.reason}` : ''}`;
        const tag = c.isCurrentMain ? ' (current)' : '';
        return `<span class="agy-hub-ma-candidate" data-agy-ma-candidate="${(0, types_1.esc)(c.providerId)}" ` +
            `data-agy-ma-available="${c.available === true ? 'true' : 'false'}">${(0, types_1.esc)(c.providerLabel || c.providerId)}${(0, types_1.esc)(tag)} · ` +
            `${(0, types_1.esc)(String(c.modelId || ''))} · ${(0, types_1.esc)(status)}</span>`;
    }).join('');
    const activeKey = `${active.providerId || 'unknown'}:${active.modelId || 'unknown'}`;
    return `<section class="agy-hub-main-agent" data-agy-main-agent="true" data-agy-ma-mode="${(0, types_1.esc)(mode)}" ` +
        `data-agy-ma-owner="${(0, types_1.esc)(ownerKey)}" data-agy-ma-solo="${soloActive ? 'true' : 'false'}">` +
        `<span class="agy-hub-ma-label">MainAgent</span>` +
        `<span class="agy-hub-ma-active" data-agy-ma-active="${(0, types_1.esc)(activeKey)}">` +
        `${(0, types_1.esc)(active.label || `${active.providerId || 'unknown'} · ${active.modelId || 'unknown'}`)}</span>` +
        `<span class="agy-hub-ma-meta" data-agy-ma-tasks="${tasksCount}" data-agy-ma-domains="${domains.length}" ` +
        `data-agy-ma-perm="${(0, types_1.esc)(permissionMode)}" data-agy-ma-handoffs="${handoffCount}">` +
        `${(0, types_1.esc)(`tasks ${tasksCount} · domains ${domains.length} · perm ${permissionMode} · handoffs ${handoffCount}`)}</span>` +
        `<span class="agy-hub-ma-context" data-agy-ma-context="${compactedTokens}/${maxTokens}">${(0, types_1.esc)(`ctx ${compactedTokens}/${maxTokens} tok`)}</span>` +
        (chips ? `<div class="agy-hub-ma-candidates" data-agy-ma-candidates="true">${chips}</div>` : '') +
        `</section>`;
}
/** Fixed panel header: title, active/idle pill, top-right tok/s rate, routing toggle, refresh button. */
function renderOverviewHeader(deps) {
    const activities = deps.snapshot?.activeSubagents || [];
    const active = activeCount(activities);
    const errors = Number(deps.snapshot?.errorAgentCount || 0);
    const pillClass = errors > 0 ? 'agy-hub-pill--err' : active > 0 ? 'agy-hub-pill--active' : 'agy-hub-pill--idle';
    const pillText = errors > 0 ? `${errors} error${errors === 1 ? '' : 's'}` : active > 0 ? `${active} active` : 'Idle';
    return (`<header class="agy-hub-panel-head">` +
        `<div class="agy-hub-panel-title">Subagent Hub</div>` +
        `<span class="agy-hub-pill ${pillClass}">${(0, types_1.esc)(pillText)}</span>` +
        `<span class="agy-hub-head-spacer"></span>` +
        renderRoutingModeToggle(deps.snapshot) +
        renderRoutingStrip(deps.snapshot) +
        `<button type="button" class="agy-hub-icon-btn" data-agy-hub-control="refresh-hub" title="Refresh" aria-label="Refresh">\u21bb</button>` +
        `<span class="agy-hub-head-rate agy-hub-tabular" title="Live tok/s rate" aria-label="Token rate" data-agy-head-rate="overview">${(0, types_1.esc)(formatTokenSpeed(resolveTokenSpeed(deps)))}</span>` +
        `</header>`);
}
function renderAnomalies(activities) {
    const anomalous = activities.filter((a) => a.anomaly && (a.status === 'running' || a.status === 'waiting' || a.status === 'failed'));
    if (anomalous.length === 0)
        return '';
    const first = anomalous[0];
    const anomaly = first.anomaly;
    const severity = anomaly.severity;
    const more = anomalous.length > 1 ? ` (+${anomalous.length - 1} more)` : '';
    return (`<div class="agy-hub-anomaly-banner" data-agy-anomaly-severity="${(0, types_1.esc)(severity)}">` +
        `<div class="agy-hub-anomaly-head">` +
        `<span class="agy-hub-anomaly-title">Anomalies &amp; Alerts</span>` +
        `<span class="agy-hub-anomaly-badge">${(0, types_1.esc)(severity.replace(/_/g, ' '))}</span>` +
        `</div>` +
        `<div class="agy-hub-anomaly-msg">${(0, types_1.esc)(anomaly.message)}${(0, types_1.esc)(more)}</div>` +
        `<div class="agy-hub-anomaly-actions">` +
        `<button type="button" class="agy-hub-btn agy-hub-btn--danger" data-agy-hub-control="abort-activity" data-agy-hub-value="${(0, types_1.esc)(first.id)}">Abort</button>` +
        `<button type="button" class="agy-hub-btn" data-agy-hub-control="recover-activity" data-agy-hub-value="${(0, types_1.esc)(first.id)}">Recover</button>` +
        `</div>` +
        `</div>`);
}
function formatTokenSpeed(tps) {
    if (!Number.isFinite(tps) || tps <= 0)
        return '0 tok/s';
    if (tps >= 1000)
        return `${(tps / 1000).toFixed(1)}k tok/s`;
    if (Number.isInteger(tps) || Math.abs(tps - Math.round(tps)) < 0.05)
        return `${Math.round(tps)} tok/s`;
    if (tps >= 10)
        return `${tps.toFixed(1).replace(/\.0$/, '')} tok/s`;
    return `${tps.toFixed(1)} tok/s`;
}
function resolveTokenSpeed(deps) {
    const activities = deps.snapshot?.activeSubagents || [];
    let live = 0;
    for (const a of activities) {
        if (a.status !== 'running' && a.status !== 'waiting')
            continue;
        if (typeof a.tokensPerSec === 'number' && Number.isFinite(a.tokensPerSec) && a.tokensPerSec > 0) {
            live += a.tokensPerSec;
        }
    }
    if (live > 0)
        return live;
    const snapSpeed = deps.snapshot?.tokensPerSec;
    return typeof snapSpeed === 'number' && Number.isFinite(snapSpeed) && snapSpeed > 0 ? snapSpeed : 0;
}
function toNonNegNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}
function overviewRunMetrics(deps) {
    const activities = deps.snapshot?.activeSubagents || [];
    let runTokens = 0;
    for (const a of activities) {
        if (a.status !== 'running' && a.status !== 'waiting')
            continue;
        runTokens += toNonNegNumber(a.totalTokens);
    }
    if (runTokens <= 0 && deps.snapshot?.providerStats) {
        for (const ps of Object.values(deps.snapshot.providerStats)) {
            runTokens += toNonNegNumber(ps.runTokens);
        }
    }
    if (runTokens <= 0)
        runTokens = toNonNegNumber(deps.stats?.session?.totalTokens);
    const hit = deps.stats?.session?.cacheHitTokens ?? 0;
    const miss = deps.stats?.session?.cacheMissTokens ?? 0;
    const rate = (0, types_1.cacheRate)(hit, miss);
    return {
        runTokens,
        ...(rate !== '\u2014' ? { runSub: `${rate} cache` } : {}),
    };
}
function overviewRangeMetrics(deps, range) {
    const summary = deps.snapshot?.windowStats?.overall?.[range];
    let tokens;
    if (summary && typeof summary.tokens === 'number' && Number.isFinite(summary.tokens)) {
        tokens = summary.tokens;
    }
    if (tokens === undefined && range === 'today') {
        const legacy = deps.stats?.today?.totalTokens;
        if (typeof legacy === 'number' && Number.isFinite(legacy) && legacy > 0) {
            tokens = legacy;
        }
        else if (deps.snapshot?.providerStats) {
            tokens = Object.values(deps.snapshot.providerStats).reduce((sum, ps) => sum + toNonNegNumber(ps.todayTokens), 0);
        }
    }
    const spendRaw = summary?.spendLabel;
    const spendLabel = typeof spendRaw === 'string' && spendRaw.trim() ? spendRaw.trim() : '\u2014';
    return { tokens: tokens ?? 0, spendLabel };
}
function renderOverviewMetricsCard(deps) {
    const range = normalizeMetricRange(deps.metricRange);
    const run = overviewRunMetrics(deps);
    const selected = overviewRangeMetrics(deps, range);
    return renderMetricsCard({
        providerId: 'overview',
        scope: 'overview',
        activeRange: range,
        expanded: deps.statsExpanded === true,
        runTokens: run.runTokens,
        runSub: run.runSub,
        tokens: selected.tokens,
        spendLabel: selected.spendLabel,
    });
}
function providerStatusText(provider, snapshot, now) {
    if ((0, types_1.isProviderCheckinId)(provider.id)) {
        const rec = snapshot?.providerCheckins?.[provider.id];
        if (rec?.running)
            return 'Signing…';
        if (rec?.quota)
            return `${rec.quota.remaining}/${rec.quota.total}`;
        if (rec?.status === 'signed' || rec?.status === 'already_signed')
            return 'Signed';
        if (rec?.loggedIn)
            return 'Ready';
        return 'Login required';
    }
    const quota = (0, types_1.hudLookupProviderEntry)(snapshot?.state?.quotas, provider.id);
    if (quota) {
        if ((0, types_1.isCoolingDown)(quota.cooldownUntil, now)) {
            return `cooldown ${(0, types_1.formatCountdown)(quota.cooldownUntil, now)}`;
        }
        if (typeof quota.balance === 'number') {
            return `${quota.currency || ''}${quota.balance}`;
        }
        if (typeof quota.remainingToday === 'number') {
            return `${quota.remainingToday} left`;
        }
    }
    if (provider.id === 'deepseek') {
        const b = (0, types_1.balanceText)(deps_balance(snapshot));
        if (b !== '--')
            return b;
    }
    return provider.configured ? 'ready' : 'unconfigured';
}
function deps_balance(snapshot) {
    const bal = snapshot?.state?.deepseek?.balanceCny;
    if (typeof bal !== 'number')
        return null;
    return { isAvailable: true, currency: 'CNY', totalBalance: String(bal), grantedBalance: null, toppedUpBalance: null, fetchedAt: null, refreshing: false };
}
/** Resolve the cooldown `until` ISO timestamp for a provider, if any. */
function cooldownUntil(provider, snapshot) {
    const quota = (0, types_1.hudLookupProviderEntry)(snapshot?.state?.quotas, provider.id);
    if (quota?.cooldownUntil)
        return quota.cooldownUntil;
    const entry = (0, types_1.hudLookupProviderEntry)(snapshot?.state?.cooldowns, provider.id);
    if (entry?.until)
        return entry.until;
    return undefined;
}
function renderAddProviderForm(deps) {
    const kind = deps.addProviderKind === 'local' ? 'local' : 'api';
    const draft = deps.addProviderDraft || {};
    const apiFormat = deps.addProviderApiFormat || 'auto';
    const discovered = deps.addProviderDiscoveredModels || [];
    const selected = new Set(deps.addProviderSelectedModels || []);
    const fetching = deps.addProviderFetching === true;
    const formatOptions = ['auto', 'openai', 'anthropic', 'google', 'ollama']
        .map((f) => `<option value="${f}"${apiFormat === f ? ' selected' : ''}>${f}</option>`)
        .join('');
    const modelList = discovered.map((m) => {
        const isSel = selected.has(m.id);
        const isDef = m.id === draft.defaultModel;
        const ctx = typeof m.context_window === 'number' && m.context_window > 0 ? `${(0, types_1.formatTokens)(m.context_window)} ctx` : '';
        return `<button type="button" class="agy-hub-model-option${isSel ? ' agy-hub-model-option--selected' : ''}${isDef ? ' agy-hub-model-option--default' : ''}" role="checkbox" aria-checked="${isSel}" data-model-id="${(0, types_1.esc)(m.id)}" data-agy-hub-control="add-provider-toggle-model" data-agy-hub-value="${(0, types_1.esc)(m.id)}">` +
            `<span class="agy-hub-model-check">${isSel ? '\u2713' : ''}</span><span class="agy-hub-model-id">${(0, types_1.esc)(m.id)}</span>` +
            (isDef ? `<span class="agy-hub-model-default-badge">default</span>` : '') +
            `<span class="agy-hub-model-meta">${(0, types_1.esc)(ctx + (0, pricingFormat_1.formatModelPriceShort)(m))}</span></button>`;
    }).join('');
    const pickerHtml = discovered.length > 0
        ? `<div class="agy-hub-model-picker"><input class="agy-hub-input" type="search" data-agy-hub-input="add-provider-model-search" placeholder="Filter models..." /><div class="agy-hub-model-options">${modelList}</div></div>` : '';
    const fetchNotice = deps.addProviderFetchError
        ? `<div class="agy-hub-provider-status agy-hub-provider-status--error">${(0, types_1.esc)(deps.addProviderFetchError)}</div>`
        : discovered.length > 0
            ? `<div class="agy-hub-provider-status agy-hub-provider-status--ok">${discovered.length} model(s) discovered, ${selected.size} selected</div>` : '';
    const apiKeyField = kind === 'api'
        ? `<label class="agy-hub-ctrl-field"><span class="agy-hub-ctrl-label">API Key</span>` +
            `<input class="agy-hub-input" type="password" autocomplete="off" name="apiKey" ` +
            `data-agy-hub-input="add-provider-api-key" placeholder="API key" value="${(0, types_1.esc)(draft.apiKey || '')}" /></label>`
        : '';
    return (`<div class="agy-hub-add-provider" data-agy-add-kind="${kind}">` +
        `<div class="agy-hub-ctrl-grid">` +
        `<label class="agy-hub-ctrl-field"><span class="agy-hub-ctrl-label">Kind</span>` +
        `<select class="agy-hub-select" name="kind" data-agy-hub-control="add-provider-kind">` +
        `<option value="api"${kind === 'api' ? ' selected' : ''}>API</option>` +
        `<option value="local"${kind === 'local' ? ' selected' : ''}>Local</option>` +
        `</select></label>` +
        `<label class="agy-hub-ctrl-field"><span class="agy-hub-ctrl-label">Name</span>` +
        `<input class="agy-hub-input" type="text" name="label" data-agy-hub-input="add-provider-name" ` +
        `placeholder="Provider name" value="${(0, types_1.esc)(draft.name || '')}" /></label>` +
        `<label class="agy-hub-ctrl-field agy-hub-add-span"><span class="agy-hub-ctrl-label">Base URL</span>` +
        `<input class="agy-hub-input" type="url" name="baseUrl" data-agy-hub-input="add-provider-base-url" ` +
        `placeholder="https://api.example.com/v1" value="${(0, types_1.esc)(draft.baseUrl || '')}" /></label>` +
        apiKeyField +
        `<label class="agy-hub-ctrl-field"><span class="agy-hub-ctrl-label">API Format</span>` +
        `<select class="agy-hub-select" name="apiFormat" data-agy-hub-control="add-provider-api-format">${formatOptions}</select></label>` +
        `<div class="agy-hub-ctrl-field agy-hub-add-span"><div class="agy-hub-add-actions">` +
        `<button type="button" class="agy-hub-btn agy-hub-btn--sm" data-agy-hub-control="add-provider-fetch-models"${fetching ? ' disabled aria-busy="true"' : ''}>${fetching ? 'Fetching Models...' : 'Fetch Models'}</button>` +
        `</div>${fetchNotice}${pickerHtml}</div>` +
        `<label class="agy-hub-ctrl-field"><span class="agy-hub-ctrl-label">Default Model</span>` +
        `<input class="agy-hub-input" type="text" name="defaultModel" data-agy-hub-input="add-provider-default-model" ` +
        `placeholder="default model" value="${(0, types_1.esc)(draft.defaultModel || '')}" /></label>` +
        `</div>` +
        `<div class="agy-hub-add-actions">` +
        `<button type="button" class="agy-hub-btn agy-hub-btn--sm agy-hub-btn--primary" ` +
        `data-agy-hub-control="add-provider-submit">Add Provider</button>` +
        `<button type="button" class="agy-hub-btn agy-hub-btn--sm" ` +
        `data-agy-hub-control="toggle-add-provider">Cancel</button>` +
        `</div>` +
        `</div>`);
}
function renderProviderRows(deps) {
    const providers = deps.snapshot?.providers || [];
    const entries = (0, types_1.collapseHudWorkbuddyOverviewProviders)(providers, deps.selectedProviderId, deps.activeWorkbuddySourceId, deps.snapshot);
    // REQ-025 — collapse qoder-cn/qoder-global into one Qoder row and trae-cn/trae-global into one Trae row (WorkBuddy pattern).
    const collapsedEntries = [];
    const seenFamily = new Set();
    for (const entry of entries) {
        const pid = entry.provider.id;
        if (pid === 'qoder-cn' || pid === 'qoder-global') {
            if (seenFamily.has('qoder'))
                continue;
            seenFamily.add('qoder');
            const preferred = deps.selectedProviderId === 'qoder-global'
                ? providers.find((p) => p.id === 'qoder-global') ?? entry.provider
                : providers.find((p) => p.id === 'qoder-cn') ?? entry.provider;
            collapsedEntries.push({ provider: preferred, unifiedFamily: 'qoder' });
            continue;
        }
        if (pid === 'trae-cn' || pid === 'trae-global') {
            if (seenFamily.has('trae'))
                continue;
            seenFamily.add('trae');
            const preferred = deps.selectedProviderId === 'trae-global'
                ? providers.find((p) => p.id === 'trae-global') ?? entry.provider
                : providers.find((p) => p.id === 'trae-cn') ?? entry.provider;
            collapsedEntries.push({ provider: preferred, unifiedFamily: 'trae' });
            continue;
        }
        collapsedEntries.push(entry);
    }
    const pinned = new Set(deps.snapshot?.state?.ui?.pinnedSlots || []);
    const icons = iconMap(deps);
    const rows = collapsedEntries
        .map(({ provider: p, unifiedWorkbuddy, unifiedWorkbuddySource, unifiedFamily }) => {
        const cat = categoryOf(p);
        const status = providerStatusText(p, deps.snapshot, deps.now);
        const valueId = unifiedWorkbuddy ? (unifiedWorkbuddySource ?? types_1.WORKBUDDY_SOURCE_CN) : p.id;
        const label = unifiedWorkbuddy
            ? 'WorkBuddy'
            : unifiedFamily === 'qoder'
                ? 'Qoder'
                : unifiedFamily === 'trae'
                    ? 'Trae'
                    : p.label || p.id;
        const isPinned = (0, types_1.isHudWorkbuddyAlias)(p.id)
            ? [...pinned].some((id) => (0, types_1.isHudWorkbuddyAlias)(id))
            : unifiedFamily === 'qoder'
                ? pinned.has('qoder-cn') || pinned.has('qoder-global')
                : unifiedFamily === 'trae'
                    ? pinned.has('trae-cn') || pinned.has('trae-global')
                    : pinned.has(p.id) || [...pinned].some((id) => (0, types_1.hudProviderIdsMatch)(id, p.id));
        const active = unifiedWorkbuddy
            ? (0, types_1.hudWorkbuddyGroupMatch)(p.id, deps.selectedProviderId)
            : unifiedFamily === 'qoder'
                ? deps.selectedProviderId === 'qoder-cn' || deps.selectedProviderId === 'qoder-global'
                : unifiedFamily === 'trae'
                    ? deps.selectedProviderId === 'trae-cn' || deps.selectedProviderId === 'trae-global'
                    : p.id === deps.selectedProviderId || (0, types_1.hudProviderIdsMatch)(p.id, deps.selectedProviderId);
        const until = cooldownUntil(p, deps.snapshot);
        const cooling = (0, types_1.isCoolingDown)(until, deps.now);
        const dotClass = !p.configured ? 'agy-hub-dot--idle' : cooling ? 'agy-hub-dot--cooldown' : 'agy-hub-dot--ok';
        const rowClass = `agy-hub-prov-row` +
            (active ? ' agy-hub-prov-row--active' : '') +
            (cooling ? ' agy-hub-cooldown' : '');
        const meta = cooling ? `cooldown ${(0, types_1.formatCountdown)(until, deps.now)}` : status;
        const compaction = (0, taskDrawer_1.providerCompactionSummary)(deps.snapshot, p.id);
        const compactionBadge = compaction ? (0, taskDrawer_1.renderCompactionBadge)(compaction) : '';
        const rowSource = p.source || ((0, types_1.isPresetDockProvider)(p.id) || (0, types_1.isHudWorkbuddyAlias)(p.id) ? 'builtin' : 'custom_config');
        const menuId = unifiedWorkbuddy ? valueId : p.id;
        const rowDeletable = p.deletable ?? rowSource === 'custom_config';
        return (`<div class="${rowClass}" data-agy-hub-provider-id="${(0, types_1.esc)(menuId)}" data-agy-hub-source="${(0, types_1.esc)(rowSource)}" data-agy-hub-provider-label="${(0, types_1.esc)(label)}" data-agy-hub-driver="${(0, types_1.esc)(p.driver || '')}" data-agy-hub-deletable="${rowDeletable ? 'true' : 'false'}"${unifiedWorkbuddy ? ' data-agy-hub-wb-unified="true"' : ''}>` +
            `<button type="button" class="agy-hub-prov-main" data-agy-hub-control="select-provider" data-agy-hub-value="${(0, types_1.esc)(valueId)}">` +
            (0, sourceDock_1.renderIconSlot)(p.id, label, icons, p.endpoint, 'agy-hub-icon-slot--sm') +
            `<span class="agy-hub-prov-name">${(0, types_1.esc)(label)}</span>` +
            `<span class="agy-hub-prov-cat">${(0, types_1.esc)(CATEGORY_LABELS[cat])}</span>` +
            compactionBadge +
            `<span class="agy-hub-dot ${dotClass}" aria-hidden="true"></span>` +
            `<span class="agy-hub-prov-status">${(0, types_1.esc)(meta)}</span>` +
            `</button>` +
            `<button type="button" class="agy-hub-pin-btn${isPinned ? ' agy-hub-active' : ''}" ` +
            `data-agy-hub-control="pin" data-agy-hub-value="${(0, types_1.esc)(valueId)}" ` +
            `title="${isPinned ? 'Unpin' : 'Pin'}" aria-label="${isPinned ? 'Unpin' : 'Pin'}">\u2605</button>` +
            `</div>`);
    })
        .join('');
    const listHtml = `<div class="agy-hub-prov-list">${rows || `<div class="agy-hub-empty">No providers configured</div>`}</div>`;
    const addOpen = deps.addProviderOpen === true;
    const addToggle = `<button type="button" class="agy-hub-btn agy-hub-btn--sm agy-hub-add-toggle${addOpen ? ' agy-hub-active' : ''}" ` +
        `data-agy-hub-control="toggle-add-provider" aria-expanded="${addOpen ? 'true' : 'false'}">+ Add Provider</button>`;
    const priorityEnabled = deps.snapshot?.state?.providerPriority?.enabled === true;
    const priorityBtn = `<button type="button" class="agy-hub-btn agy-hub-btn--sm agy-hub-priority-btn${priorityEnabled ? ' agy-hub-active' : ''}" ` +
        `data-agy-hub-control="open-priority-modal">` +
        `Subagents Priority <span class="agy-hub-priority-badge${priorityEnabled ? ' agy-hub-priority-badge--on' : ''}">${priorityEnabled ? 'On' : 'Off'}</span>` +
        `</button>`;
    return (`<div class="agy-hub-card agy-hub-providers-card">` +
        listHtml +
        `<div class="agy-hub-prov-footer">${addToggle}${priorityBtn}</div>` +
        (addOpen ? renderAddProviderForm(deps) : '') +
        `</div>`);
}
/** Merge saved priority order with all visible providers (each provider once). */
function mergeProviderPriorityOrder(providers, savedOrder) {
    const byId = new Map();
    for (const p of providers)
        byId.set(p.id, p);
    const out = [];
    const seen = new Set();
    if (Array.isArray(savedOrder)) {
        for (const id of savedOrder) {
            const p = byId.get(id);
            if (p && !seen.has(p.id)) {
                seen.add(p.id);
                out.push(p);
            }
        }
    }
    for (const p of providers) {
        if (!seen.has(p.id)) {
            seen.add(p.id);
            out.push(p);
        }
    }
    return out;
}
function renderPriorityModal(deps) {
    const providers = deps.snapshot?.providers || [];
    const priority = deps.snapshot?.state?.providerPriority;
    const enabled = priority?.enabled === true;
    const ordered = mergeProviderPriorityOrder(providers, priority?.order);
    const icons = iconMap(deps);
    const rows = ordered
        .map((p, idx) => {
        const isFirst = idx === 0;
        const isLast = idx === ordered.length - 1;
        return (`<div class="agy-hub-priority-row" data-agy-hub-provider="${(0, types_1.esc)(p.id)}">` +
            `<span class="agy-hub-priority-rank">#${idx + 1}</span>` +
            (0, sourceDock_1.renderIconSlot)(p.id, p.label || p.id, icons, p.endpoint, 'agy-hub-icon-slot--sm') +
            `<span class="agy-hub-priority-name">${(0, types_1.esc)(p.label || p.id)}</span>` +
            `<span class="agy-hub-priority-actions">` +
            `<button type="button" class="agy-hub-btn agy-hub-btn--sm agy-hub-priority-move-btn" ` +
            `data-agy-hub-control="priority-move-up" data-agy-hub-value="${(0, types_1.esc)(p.id)}" ` +
            `aria-label="Move ${(0, types_1.esc)(p.label || p.id)} up"${isFirst ? ' disabled' : ''}>\u2191</button>` +
            `<button type="button" class="agy-hub-btn agy-hub-btn--sm agy-hub-priority-move-btn" ` +
            `data-agy-hub-control="priority-move-down" data-agy-hub-value="${(0, types_1.esc)(p.id)}" ` +
            `aria-label="Move ${(0, types_1.esc)(p.label || p.id)} down"${isLast ? ' disabled' : ''}>\u2193</button>` +
            `</span>` +
            `</div>`);
    })
        .join('');
    return (`<div class="agy-hub-wb-modal-backdrop" role="dialog" aria-modal="true" aria-label="Subagents Priority">` +
        `<div class="agy-hub-wb-modal agy-hub-priority-modal">` +
        `<div class="agy-hub-wb-modal-head">` +
        `<span class="agy-hub-wb-modal-title">Subagents Priority</span>` +
        `<button type="button" class="agy-hub-icon-btn agy-hub-wb-modal-close" ` +
        `data-agy-hub-control="priority-modal-close" aria-label="Close">&times;</button>` +
        `</div>` +
        `<div class="agy-hub-priority-toggle-row">` +
        `<span class="agy-hub-priority-toggle-label">Use Priority Order</span>` +
        `<button type="button" class="agy-hub-btn agy-hub-btn--sm agy-hub-priority-toggle-btn${enabled ? ' agy-hub-active' : ''}" ` +
        `data-agy-hub-control="priority-toggle" aria-pressed="${enabled ? 'true' : 'false'}">${enabled ? 'ON' : 'OFF'}</button>` +
        `</div>` +
        `<div class="agy-hub-priority-list${enabled ? '' : ' agy-hub-priority-list--disabled'}">` +
        (rows || `<div class="agy-hub-empty">No providers configured</div>`) +
        `</div>` +
        `<div class="agy-hub-wb-modal-foot">` +
        `<button type="button" class="agy-hub-btn agy-hub-btn--sm" data-agy-hub-control="priority-modal-close">Done</button>` +
        `</div>` +
        `</div>` +
        `</div>`);
}
exports.CAPSULE_METRIC_OPTIONS = [
    { id: 'auto', label: 'Auto (default)' },
    { id: 'rate', label: 'Token speed' },
    { id: 'quota', label: 'Quota / Balance' },
    { id: 'today_tokens', label: 'Today tokens' },
    { id: 'today_cost', label: 'Today cost' },
    { id: 'checkin', label: 'Check-in status' },
];
function normalizeCapsuleMetric(value) {
    return exports.CAPSULE_METRIC_OPTIONS.some((option) => option.id === value)
        ? value
        : 'auto';
}
function renderCapsuleDisplayCard(deps) {
    const active = normalizeCapsuleMetric(deps.snapshot?.state?.ui?.capsuleMetric);
    const options = exports.CAPSULE_METRIC_OPTIONS.map((option) => `<option value="${option.id}"${option.id === active ? ' selected' : ''}>${(0, types_1.esc)(option.label)}</option>`).join('');
    return (`<div class="agy-hub-capsule-display" data-agy-hub-card="capsule-display">` +
        `<label class="agy-hub-ctrl-field"><span class="agy-hub-ctrl-label">Capsule Display</span>` +
        `<select class="agy-hub-select" data-agy-hub-control="capsule-metric" aria-label="Capsule display metric">${options}</select>` +
        `</label></div>`);
}
function renderOverrides(deps) {
    const config = deps.subagentConfig;
    const models = config?.models || [];
    const overrides = deps.snapshot?.state?.subagentOverrides || {};
    const defaults = deps.snapshot?.state?.subagentDefaults || {};
    const optionLabels = {
        inherit: 'Inherit',
        free_then_cheap: 'Free \u2192 Cheap \u2192 Fast',
        lock: 'Lock',
    };
    const rows = models
        .map((m) => {
        const policy = overrides[m.name];
        const defaultPolicy = defaults[m.name];
        let mode = 'inherit';
        if (policy && (policy.mode === 'lock' || policy.mode === 'fixed'))
            mode = 'lock';
        else if (policy && policy.mode === 'free_then_cheap')
            mode = 'free_then_cheap';
        else if (defaultPolicy && defaultPolicy.strategy === 'free_then_cheap')
            mode = 'free_then_cheap';
        const opts = ['inherit', 'free_then_cheap', 'lock']
            .map((v) => `<option value="${v}"${v === mode ? ' selected' : ''}>${(0, types_1.esc)(optionLabels[v])}</option>`)
            .join('');
        return (`<div class="agy-hub-override-row">` +
            `<span class="agy-hub-override-name">${(0, types_1.esc)(m.displayName || m.name)}</span>` +
            `<select class="agy-hub-select" data-agy-hub-control="subagent-override" data-agy-hub-value="${(0, types_1.esc)(m.name)}">${opts}</select>` +
            `</div>`);
    })
        .join('');
    return (`<details class="agy-hub-accordion">` +
        `<summary>Subagent Overrides</summary>` +
        `<div class="agy-hub-accordion-body">` +
        `<button type="button" class="agy-hub-btn" data-agy-hub-control="apply-free-cheap-fast">Apply Free \u2192 Cheap \u2192 Fast</button>` +
        (rows || `<div class="agy-hub-empty">No subagent models</div>`) +
        `</div>` +
        `</details>`);
}
const ORCHESTRATOR_TIER_LABELS = {
    tier_reasoning: 'Reasoning',
    tier_standard: 'Standard',
    tier_fast: 'Fast',
};
const ORCHESTRATOR_TIER_ORDER = [
    'tier_reasoning',
    'tier_standard',
    'tier_fast',
];
function orchestratorTierLabel(tier) {
    return ORCHESTRATOR_TIER_LABELS[tier] ?? tier;
}
function formatOrchestratorCooldown(untilMs, nowMs) {
    if (typeof untilMs !== 'number' || !Number.isFinite(untilMs))
        return '';
    const remainingSec = Math.max(0, Math.ceil((untilMs - nowMs) / 1000));
    if (remainingSec <= 0)
        return '';
    if (remainingSec >= 60) {
        const minutes = Math.floor(remainingSec / 60);
        const seconds = remainingSec % 60;
        return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
    }
    return `${remainingSec}s`;
}
function renderOrchestratorWorkerChip(worker, nowMs) {
    const cooldown = formatOrchestratorCooldown(worker.cooldownUntilMs, nowMs);
    const stateText = cooldown ? `${worker.state} ${cooldown}` : worker.state;
    const errorText = worker.lastErrorCode ? ` · ${worker.lastErrorCode}` : '';
    const accountText = worker.accountKey ? ` (${worker.accountKey})` : '';
    const concurrencyText = `${worker.inFlight}/${worker.maxConcurrency}`;
    return (`<span class="agy-hub-orch-worker" data-agy-orchestrator-worker="${(0, types_1.esc)(worker.workerId)}"` +
        ` data-agy-orchestrator-worker-state="${(0, types_1.esc)(worker.state)}">` +
        `<span class="agy-hub-orch-worker-provider">${(0, types_1.esc)(worker.providerId)}${(0, types_1.esc)(accountText)}</span>` +
        ` · <span class="agy-hub-orch-worker-state">${(0, types_1.esc)(stateText)}</span>` +
        ` · <span class="agy-hub-orch-worker-load">${(0, types_1.esc)(concurrencyText)}</span>` +
        (errorText ? `<span class="agy-hub-orch-worker-error">${(0, types_1.esc)(errorText)}</span>` : '') +
        `</span>`);
}
function renderOrchestratorTierGroup(tier, workers, nowMs) {
    const stateCounts = new Map();
    for (const worker of workers) {
        stateCounts.set(worker.state, (stateCounts.get(worker.state) || 0) + 1);
    }
    const summary = Array.from(stateCounts.entries())
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([state, count]) => `${state} ${count}`)
        .join(' · ');
    return (`<div class="agy-hub-orch-tier" data-agy-orchestrator-tier="${(0, types_1.esc)(tier)}">` +
        `<div class="agy-hub-orch-tier-head"><span class="agy-hub-orch-tier-name">${(0, types_1.esc)(orchestratorTierLabel(tier))}</span>` +
        `<span class="agy-hub-orch-tier-counts">${(0, types_1.esc)(summary || 'no workers')}</span></div>` +
        `<div class="agy-hub-orch-workers">${workers.map((worker) => renderOrchestratorWorkerChip(worker, nowMs)).join('')}</div>` +
        `</div>`);
}
function renderOrchestratorRun(run, nowMs) {
    const tasks = run.tasks;
    const pct = tasks.total > 0 ? Math.round((tasks.done / tasks.total) * 100) : 0;
    const displayStatus = run.done ? 'DONE' : run.status;
    const statusClass = run.done
        ? run.status === 'ALL_DONE'
            ? 'agy-hub-orch-status--done'
            : 'agy-hub-orch-status--warn'
        : 'agy-hub-orch-status--active';
    const byTier = new Map();
    for (const worker of run.workers) {
        const list = byTier.get(worker.tier) || [];
        list.push(worker);
        byTier.set(worker.tier, list);
    }
    const tiers = Array.from(byTier.keys()).sort((a, b) => {
        const ai = ORCHESTRATOR_TIER_ORDER.indexOf(a);
        const bi = ORCHESTRATOR_TIER_ORDER.indexOf(b);
        if (ai !== -1 || bi !== -1)
            return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
        return a.localeCompare(b);
    });
    const safeRunId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(run.runId) && !run.runId.includes('..');
    const canAbort = safeRunId && !run.done && run.status === 'RUNNING';
    const stats = run.stats;
    return (`<div class="agy-hub-orch-run" data-agy-orchestrator-run="${(0, types_1.esc)(run.runId)}"` +
        ` data-agy-orchestrator-done="${run.done ? 'true' : 'false'}">` +
        `<div class="agy-hub-orch-run-head">` +
        `<span class="agy-hub-orch-run-id">${(0, types_1.esc)(run.runId)}</span>` +
        `<span class="agy-hub-orch-status ${statusClass}" data-agy-orchestrator-status="${(0, types_1.esc)(displayStatus)}">${(0, types_1.esc)(displayStatus)}</span>` +
        `<span class="agy-hub-orch-progress">${tasks.done}/${tasks.total} (${pct}%)</span>` +
        (canAbort
            ? `<button type="button" class="agy-hub-btn agy-hub-btn--danger" data-agy-hub-control="abort-orchestrator" data-agy-hub-value="${(0, types_1.esc)(run.runId)}">Abort</button>`
            : '') +
        `</div>` +
        `<div class="agy-hub-orch-stats">` +
        `<span class="agy-hub-orch-stat">tokens saved ~${(0, types_1.esc)((0, types_1.formatTokens)(Math.max(0, stats.savedTokensEst)))}</span>` +
        `<span class="agy-hub-orch-stat">switches ${stats.workerSwitches}</span>` +
        `<span class="agy-hub-orch-stat">faults ${stats.workerFaults}</span>` +
        `<span class="agy-hub-orch-stat">escalated ${stats.escalated}</span>` +
        `<span class="agy-hub-orch-stat">review rejects ${stats.reviewRejects}</span>` +
        `<span class="agy-hub-orch-stat">wakeups ${stats.mainWakeups}</span>` +
        `</div>` +
        `<div class="agy-hub-orch-tiers">${tiers
            .map((tier) => renderOrchestratorTierGroup(tier, byTier.get(tier) || [], nowMs))
            .join('')}</div>` +
        `</div>`);
}
function renderOrchestratorCard(deps) {
    const summary = (0, types_1.resolveOrchestratorSummary)(deps.snapshot);
    if (!summary || !Array.isArray(summary.runs) || summary.runs.length === 0)
        return '';
    const ordered = [...summary.runs].sort((a, b) => {
        if (a.done !== b.done)
            return a.done ? 1 : -1;
        return b.updatedAt - a.updatedAt;
    });
    const activeRuns = ordered.filter((run) => !run.done).length;
    const badge = activeRuns > 0
        ? `<span class="agy-hub-orch-badge agy-hub-orch-badge--active">${activeRuns} active</span>`
        : `<span class="agy-hub-orch-badge">idle</span>`;
    return (`<section class="agy-hub-card agy-hub-orch-card" data-agy-hub-card="orchestrator"` +
        ` data-agy-orchestrator-active="${activeRuns}" data-agy-orchestrator-total="${ordered.length}">` +
        `<div class="agy-hub-orch-head">` +
        `<span class="agy-hub-orch-title">Orchestrator (read-only)</span>` +
        badge +
        `</div>` +
        `<div class="agy-hub-orch-runs">${ordered
            .slice(0, 8)
            .map((run) => renderOrchestratorRun(run, deps.now))
            .join('')}</div>` +
        `</section>`);
}
/** Full Overview panel body (header is rendered separately by the popover). */
function renderOverviewPanel(deps) {
    const activities = deps.snapshot?.activeSubagents || [];
    const drawer = deps.taskDrawerHtml !== undefined
        ? deps.taskDrawerHtml
        : deps.snapshot && (deps.snapshot.state?.tasks?.length ?? 0) > 0
            ? (0, taskDrawer_1.renderTaskDrawer)(deps.snapshot, deps.now)
            : '';
    return (`<div class="agy-hub-overview" data-agy-hub-card="overview">` +
        renderAnomalies(activities) +
        renderArchitectureBar(deps) +
        renderOverviewMetricsCard(deps) +
        renderOrchestratorCard(deps) +
        renderCapsuleDisplayCard(deps) +
        renderProviderRows(deps) +
        renderOverrides(deps) +
        drawer +
        (deps.priorityModalOpen === true ? renderPriorityModal(deps) : '') +
        `</div>`);
}
/** Right-click context menu for provider rows/headers (rendered outside the panel shell). */
function renderProviderContextMenu(deps) {
    const menu = deps.providerContextMenu;
    if (!menu)
        return '';
    const provider = (deps.snapshot?.providers || []).find((p) => p.id === menu.providerId || (0, types_1.hudProviderIdsMatch)(p.id, menu.providerId));
    const source = menu.source || provider?.source || ((0, types_1.isPresetDockProvider)(menu.providerId) || (0, types_1.isHudWorkbuddyAlias)(menu.providerId) ? 'builtin' : 'custom_config');
    const label = menu.label || provider?.label || menu.providerId;
    const isCli = menu.isCli ?? provider?.driver === 'cli_subagent';
    const tasks = deps.snapshot?.state?.tasks || [];
    const running = menu.runningTasks ?? tasks.filter((t) => (t.status === 'running' || t.status === 'queued') && typeof t.provider === 'string' && (t.provider === menu.providerId || t.provider.startsWith(menu.providerId + ':'))).length;
    const disabled = (deps.snapshot?.state?.disabledProviders || []).includes(menu.providerId);
    const item = (control, text, extraClass = '') => `<button type="button" class="agy-hub-context-item${extraClass ? ' ' + extraClass : ''}" data-agy-hub-control="${control}" data-agy-hub-value="${(0, types_1.esc)(menu.providerId)}">${(0, types_1.esc)(text)}</button>`;
    let items = '';
    if (source === 'custom_config') {
        items =
            item('provider-menu-fetch-models', 'Fetch Models') +
                item('provider-menu-refresh-pricing', 'Refresh Pricing') +
                `<div class="agy-hub-context-divider"></div>` +
                item('provider-menu-toggle-disabled', disabled ? 'Enable Provider' : 'Disable Provider') +
                `<div class="agy-hub-context-divider"></div>` +
                item('provider-menu-delete', 'Delete Provider...', 'agy-hub-context-item--danger');
    }
    else if (source === 'custom_models') {
        items =
            item('provider-menu-toggle-disabled', disabled ? 'Enable in Hub' : 'Disable in Hub') +
                item('provider-menu-promote', 'Promote to Hub Provider') +
                `<div class="agy-hub-context-note">Managed in Models &amp; Usage</div>`;
    }
    else {
        items =
            (isCli ? '' : item('provider-menu-fetch-models', 'Fetch Models') + item('provider-menu-refresh-pricing', 'Refresh Pricing')) +
                item('provider-menu-toggle-disabled', disabled ? 'Enable Provider' : 'Disable Provider') +
                (isCli ? '' : `<div class="agy-hub-context-divider"></div>` + item('provider-menu-reset', 'Reset to Default'));
    }
    const confirmHtml = `<div class="agy-hub-context-confirm">` +
        `<div class="agy-hub-context-confirm-title">Delete ${(0, types_1.esc)(label)} (${(0, types_1.esc)(menu.providerId)})?</div>` +
        `<div class="agy-hub-context-confirm-text">Saved config, models and pricing for this provider will be removed.</div>` +
        (running > 0 ? `<div class="agy-hub-context-confirm-warn">${running} running task(s) will be aborted.</div>` : '') +
        `<div class="agy-hub-context-confirm-actions">` +
        `<button type="button" class="agy-hub-btn agy-hub-btn--sm agy-hub-btn--danger" data-agy-hub-control="provider-menu-confirm-delete" data-agy-hub-value="${(0, types_1.esc)(menu.providerId)}">Confirm Delete</button>` +
        `<button type="button" class="agy-hub-btn agy-hub-btn--sm" data-agy-hub-control="provider-menu-cancel-delete" data-agy-hub-value="${(0, types_1.esc)(menu.providerId)}">Cancel</button>` +
        `</div></div>`;
    const left = Math.max(8, Math.round(menu.x));
    const top = Math.max(8, Math.round(menu.y));
    return (`<div class="agy-hub-context-menu" role="menu" data-agy-hub-context-menu="true" style="left:${left}px;top:${top}px">` +
        `<div class="agy-hub-context-title">${(0, types_1.esc)(label)}</div>` +
        (menu.confirmDelete ? confirmHtml : items) +
        `</div>`);
}
//# sourceMappingURL=overviewPanel.js.map