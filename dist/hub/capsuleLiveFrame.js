"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.CapsuleFrameCoalescer = exports.CAPSULE_STREAM_COALESCE_MS = void 0;
exports.deriveCapsuleSpeedTier = deriveCapsuleSpeedTier;
exports.computeNextCapsuleDeadlineMs = computeNextCapsuleDeadlineMs;
exports.buildCapsuleLiveFrame = buildCapsuleLiveFrame;
exports.isCapsuleStateTransition = isCapsuleStateTransition;
exports.isCapsuleFrameEqual = isCapsuleFrameEqual;
/**
 * REQ-038 Slice 1 — Ultra-lightweight Capsule Live Frame builder & coalescer.
 *
 * Separates high-frequency capsule updates from full HubPublicSnapshot payloads:
 *  - Compact scalar frame (~200-300 bytes) fusing Proxy + Subagent live activity.
 *  - State transitions (`phase`, `activeCount`, `anomalyLevel`, `settledSeq`,
 *    `primaryId`, `capsuleMetric`) emit immediately (0ms delay).
 *  - Streaming numeric deltas (`rateTps`, `todayTokens`, `quotaText`) coalesce on
 *    a trailing 100ms window (<= 10 emits/sec) and emit 0 frames when unchanged.
 *  - Computes exact `nextDeadlineMs` so the renderer uses a single one-shot
 *    timeout instead of a permanent 1s polling loop (0 timers when idle).
 */
const hudVisualState_1 = require("./hudVisualState");
exports.CAPSULE_STREAM_COALESCE_MS = 100;
function deriveCapsuleSpeedTier(rateTps, activeCount) {
    const tps = Number.isFinite(rateTps) && rateTps > 0 ? rateTps : 0;
    if (tps >= 60 || activeCount >= 3)
        return 'fast';
    if (tps >= 18 || activeCount >= 2)
        return 'mid';
    return 'slow';
}
function parseIsoMs(raw) {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0)
        return raw;
    if (typeof raw === 'string' && raw.trim()) {
        const ms = Date.parse(raw);
        if (Number.isFinite(ms) && ms > 0)
            return ms;
    }
    return null;
}
/**
 * Computes the earliest future timestamp at which capsule visual state will
 * change purely due to elapsed time (waiting threshold, settled exit, flash
 * expiry, or cooldown expiry). Returns `null` when completely static/idle.
 */
function computeNextCapsuleDeadlineMs(snapshot, visual, nowMs, extra) {
    let earliest = null;
    const consider = (ts) => {
        if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= nowMs)
            return;
        if (earliest === null || ts < earliest)
            earliest = ts;
    };
    if (visual.phase === 'settled') {
        const settledAt = extra?.settledAtMs ?? nowMs;
        consider(settledAt + hudVisualState_1.SETTLED_DURATION_MS);
    }
    if (visual.phase === 'running' || visual.phase === 'parallel') {
        for (const act of snapshot?.activeSubagents ?? []) {
            if (!act || act.status !== 'running')
                continue;
            const lastMs = parseIsoMs(act.lastOutputAt) ??
                parseIsoMs(act.startedAt);
            if (lastMs !== null) {
                consider(lastMs + hudVisualState_1.WAITING_THRESHOLD_MS);
            }
        }
    }
    consider(extra?.flashUntilMs);
    const cooldowns = snapshot?.state?.cooldowns;
    if (cooldowns && typeof cooldowns === 'object') {
        for (const entry of Object.values(cooldowns)) {
            consider(parseIsoMs(entry?.until));
        }
    }
    return earliest;
}
function resolvePrimaryId(snapshot) {
    const active = (snapshot.activeSubagents ?? []).find((a) => a && (a.status === 'running' || a.status === 'waiting'));
    if (active?.providerId)
        return active.providerId;
    const locked = snapshot.state?.routing?.lockedTarget;
    if (locked && locked !== 'auto' && !locked.startsWith('tier:')) {
        return locked.split(':')[0] || 'overview';
    }
    return snapshot.providers?.[0]?.id || 'deepseek';
}
function resolveQuotaText(snapshot, primaryId) {
    const q = snapshot.state?.quotas?.[primaryId];
    if (q && typeof q.balance === 'number' && Number.isFinite(q.balance)) {
        const sym = q.currency === 'CNY' ? '¥' : '$';
        return `${sym}${q.balance.toFixed(2)}`;
    }
    return '';
}
/**
 * Builds a compact, self-contained `CapsuleLiveFrame` from a `HubPublicSnapshot`
 * plus optional Proxy live stats.
 */
function buildCapsuleLiveFrame(snapshot, rev, nowMs = Date.now(), opts) {
    const visual = snapshot.visualState ?? (0, hudVisualState_1.deriveHudVisualTelemetry)(snapshot, nowMs);
    const primaryId = resolvePrimaryId(snapshot);
    let subagentRate = 0;
    for (const act of snapshot.activeSubagents ?? []) {
        if (!act || (act.status !== 'running' && act.status !== 'waiting'))
            continue;
        if (typeof act.tokensPerSec === 'number' && Number.isFinite(act.tokensPerSec) && act.tokensPerSec > 0) {
            subagentRate += act.tokensPerSec;
        }
    }
    const snapRate = typeof snapshot.tokensPerSec === 'number' && Number.isFinite(snapshot.tokensPerSec) && snapshot.tokensPerSec > 0
        ? snapshot.tokensPerSec
        : 0;
    const proxyRate = typeof opts?.proxyRateTps === 'number' && Number.isFinite(opts.proxyRateTps) && opts.proxyRateTps > 0
        ? opts.proxyRateTps
        : 0;
    const rateTps = Math.round(Math.max(subagentRate, snapRate, proxyRate) * 10) / 10;
    const fromProvider = snapshot.providerStats?.[primaryId]?.todayTokens ?? 0;
    const fromWindow = snapshot.windowStats?.byProvider?.[primaryId]?.today?.tokens ?? 0;
    const todayTokens = Math.max(fromWindow, fromProvider, opts?.proxyTodayTokens ?? 0);
    const todayCostRaw = snapshot.windowStats?.byProvider?.[primaryId]?.today?.spendLabel;
    const todayCostText = typeof todayCostRaw === 'string' && todayCostRaw.trim() ? todayCostRaw.trim() : '—';
    const capsuleMetric = snapshot.state?.ui?.capsuleMetric || 'auto';
    const nextDeadlineMs = computeNextCapsuleDeadlineMs(snapshot, visual, nowMs, {
        settledAtMs: opts?.settledAtMs,
        flashUntilMs: opts?.flashUntilMs,
    });
    return {
        rev,
        phase: visual.phase,
        activeCount: visual.activeCount,
        speedTier: deriveCapsuleSpeedTier(rateTps, visual.activeCount),
        anomalyLevel: visual.anomalyLevel,
        anomalyCount: visual.anomalyCount,
        ...(typeof visual.settledSeq === 'number' ? { settledSeq: visual.settledSeq } : {}),
        primaryId,
        quotaText: resolveQuotaText(snapshot, primaryId),
        rateTps,
        todayTokens,
        todayCostText,
        capsuleMetric,
        nextDeadlineMs,
        ts: nowMs,
    };
}
function isCapsuleStateTransition(prev, next) {
    if (!prev)
        return true;
    return (prev.phase !== next.phase ||
        prev.activeCount !== next.activeCount ||
        prev.anomalyLevel !== next.anomalyLevel ||
        prev.anomalyCount !== next.anomalyCount ||
        prev.settledSeq !== next.settledSeq ||
        prev.primaryId !== next.primaryId ||
        prev.capsuleMetric !== next.capsuleMetric ||
        prev.speedTier !== next.speedTier);
}
function isCapsuleFrameEqual(prev, next) {
    if (!prev)
        return false;
    return (!isCapsuleStateTransition(prev, next) &&
        prev.quotaText === next.quotaText &&
        prev.rateTps === next.rateTps &&
        prev.todayTokens === next.todayTokens &&
        prev.todayCostText === next.todayCostText &&
        prev.nextDeadlineMs === next.nextDeadlineMs);
}
/**
 * Coalesces high-frequency capsule updates:
 *  - State transitions emit immediately (0ms).
 *  - Numeric streaming deltas emit at most once per `coalesceMs` (default 100ms, trailing edge).
 *  - Identical frames are silently dropped (0 IPC overhead).
 */
class CapsuleFrameCoalescer {
    constructor(options) {
        this.lastEmitted = null;
        this.lastEmitAt = 0;
        this.pending = null;
        this.timer = null;
        this.disposed = false;
        this.emit = options.emit;
        this.coalesceMs = Math.max(16, options.coalesceMs ?? exports.CAPSULE_STREAM_COALESCE_MS);
        this.now = options.now ?? Date.now;
    }
    push(frame) {
        if (this.disposed)
            return;
        if (isCapsuleFrameEqual(this.lastEmitted, frame)) {
            return;
        }
        const immediate = isCapsuleStateTransition(this.lastEmitted, frame);
        const elapsed = this.now() - this.lastEmitAt;
        if (immediate || elapsed >= this.coalesceMs) {
            this.flushNow(frame);
            return;
        }
        this.pending = frame;
        if (this.timer === null) {
            const waitMs = Math.max(1, this.coalesceMs - elapsed);
            this.timer = setTimeout(() => {
                this.timer = null;
                if (this.disposed || !this.pending)
                    return;
                const next = this.pending;
                this.pending = null;
                if (!isCapsuleFrameEqual(this.lastEmitted, next)) {
                    this.flushNow(next);
                }
            }, waitMs);
            this.timer.unref?.();
        }
    }
    flushNow(frame) {
        if (this.timer !== null) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        this.pending = null;
        this.lastEmitted = frame;
        this.lastEmitAt = this.now();
        this.emit(frame);
    }
    getLastFrame() {
        return this.lastEmitted;
    }
    dispose() {
        this.disposed = true;
        if (this.timer !== null) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        this.pending = null;
    }
}
exports.CapsuleFrameCoalescer = CapsuleFrameCoalescer;
//# sourceMappingURL=capsuleLiveFrame.js.map