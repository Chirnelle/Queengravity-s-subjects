"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.FORBIDDEN_AUTOTUNE_KEYS = exports.ALLOWED_AUTOTUNE_KEYS = void 0;
exports.defaultAgentAutoTuneState = defaultAgentAutoTuneState;
exports.normalizeAgentAutoTuneState = normalizeAgentAutoTuneState;
exports.validateAutoTuneChanges = validateAutoTuneChanges;
exports.buildHubHealthReport = buildHubHealthReport;
exports.createAutoTuneId = createAutoTuneId;
/**
 * Authorized Agent Self-Tuning (`Agent Auto-Tune`).
 *
 * Security invariants:
 * - Authorization mode (`off` | `approve` | `auto_safe`) defaults to `off` and
 *   may ONLY be changed by the local user via HUD IPC (never via MCP/HTTP).
 * - Only explicitly whitelisted performance/routing knobs may be tuned.
 * - Security-critical settings (architecture, strictRestrictions, swarm,
 *   permissions, lowPrivacy, verification, credentials, agentAutoTune itself)
 *   are hard-rejected with 403 `FORBIDDEN_SETTING`.
 * - Every applied change snapshots prior state (up to 10 snapshots) for
 *   one-click HUD rollback and records an audit entry.
 */
const crypto = __importStar(require("node:crypto"));
const MAX_PROPOSALS = 10;
const MAX_SNAPSHOTS = 10;
const MAX_AUDIT_LOG = 30;
const MIN_QUARANTINE_SEC = 60;
const MAX_QUARANTINE_SEC = 86400;
const MIN_IDLE_MIN = 5;
const MAX_IDLE_MIN = 60;
exports.ALLOWED_AUTOTUNE_KEYS = new Set([
    'providerPriorityOrder',
    'clearStaleCooldowns',
    'quarantineModels',
    'enableProviders',
    'disableProviders',
    'idleShutdownMinutes',
]);
exports.FORBIDDEN_AUTOTUNE_KEYS = new Set([
    'architecture',
    'architectureMode',
    'mode',
    'strictRestrictions',
    'swarm',
    'permissionMode',
    'lowPrivacy',
    'allowWriteEdits',
    'verification',
    'apiKey',
    'api_key',
    'token',
    'credentials',
    'agentAutoTune',
    'webAccess',
    'boss',
]);
function defaultAgentAutoTuneState() {
    return {
        mode: 'off',
        proposals: [],
        snapshots: [],
        auditLog: [],
    };
}
function normalizeAgentAutoTuneState(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return defaultAgentAutoTuneState();
    }
    const obj = raw;
    const mode = obj.mode === 'approve' || obj.mode === 'auto_safe' ? obj.mode : 'off';
    const proposals = Array.isArray(obj.proposals)
        ? obj.proposals.slice(0, MAX_PROPOSALS)
        : [];
    const snapshots = Array.isArray(obj.snapshots)
        ? obj.snapshots.slice(0, MAX_SNAPSHOTS)
        : [];
    const auditLog = Array.isArray(obj.auditLog)
        ? obj.auditLog.slice(0, MAX_AUDIT_LOG)
        : [];
    return { mode, proposals, snapshots, auditLog };
}
function validateAutoTuneChanges(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { ok: false, status: 400, code: 'INVALID_CHANGES', error: 'changes must be a JSON object.' };
    }
    const obj = raw;
    const keys = Object.keys(obj);
    if (keys.length === 0) {
        return { ok: false, status: 400, code: 'INVALID_CHANGES', error: 'changes must include at least one whitelisted field.' };
    }
    for (const key of keys) {
        if (exports.FORBIDDEN_AUTOTUNE_KEYS.has(key) || !exports.ALLOWED_AUTOTUNE_KEYS.has(key)) {
            return {
                ok: false,
                status: 403,
                code: 'FORBIDDEN_SETTING',
                error: `Setting "${key}" cannot be modified by Agent Auto-Tune.`,
            };
        }
    }
    const out = {};
    if (obj.providerPriorityOrder !== undefined) {
        if (!Array.isArray(obj.providerPriorityOrder) || obj.providerPriorityOrder.length === 0) {
            return { ok: false, status: 400, code: 'INVALID_CHANGES', error: 'providerPriorityOrder must be a non-empty string array.' };
        }
        const clean = obj.providerPriorityOrder
            .map((s) => (typeof s === 'string' ? s.trim() : ''))
            .filter((s) => s.length > 0 && s.length <= 64);
        if (clean.length === 0) {
            return { ok: false, status: 400, code: 'INVALID_CHANGES', error: 'providerPriorityOrder contains no valid provider IDs.' };
        }
        out.providerPriorityOrder = [...new Set(clean)].slice(0, 32);
    }
    if (obj.clearStaleCooldowns !== undefined) {
        if (typeof obj.clearStaleCooldowns !== 'boolean') {
            return { ok: false, status: 400, code: 'INVALID_CHANGES', error: 'clearStaleCooldowns must be boolean.' };
        }
        out.clearStaleCooldowns = obj.clearStaleCooldowns;
    }
    if (obj.quarantineModels !== undefined) {
        if (!Array.isArray(obj.quarantineModels)) {
            return { ok: false, status: 400, code: 'INVALID_CHANGES', error: 'quarantineModels must be an array.' };
        }
        const items = [];
        for (const entry of obj.quarantineModels.slice(0, 20)) {
            if (!entry || typeof entry !== 'object')
                continue;
            const rec = entry;
            const nodeKey = typeof rec.nodeKey === 'string' ? rec.nodeKey.trim() : '';
            if (!nodeKey || !nodeKey.includes(':'))
                continue;
            const rawDur = typeof rec.durationSec === 'number' && Number.isFinite(rec.durationSec) ? rec.durationSec : 3600;
            const durationSec = Math.max(MIN_QUARANTINE_SEC, Math.min(MAX_QUARANTINE_SEC, Math.round(rawDur)));
            const reason = typeof rec.reason === 'string' && rec.reason.trim() ? rec.reason.trim().slice(0, 120) : 'auto_tune_quarantine';
            items.push({ nodeKey, reason, durationSec });
        }
        out.quarantineModels = items;
    }
    if (obj.enableProviders !== undefined) {
        if (!Array.isArray(obj.enableProviders)) {
            return { ok: false, status: 400, code: 'INVALID_CHANGES', error: 'enableProviders must be a string array.' };
        }
        out.enableProviders = [...new Set(obj.enableProviders.map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean))].slice(0, 20);
    }
    if (obj.disableProviders !== undefined) {
        if (!Array.isArray(obj.disableProviders)) {
            return { ok: false, status: 400, code: 'INVALID_CHANGES', error: 'disableProviders must be a string array.' };
        }
        out.disableProviders = [...new Set(obj.disableProviders.map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean))].slice(0, 20);
    }
    if (obj.idleShutdownMinutes !== undefined) {
        if (!obj.idleShutdownMinutes || typeof obj.idleShutdownMinutes !== 'object' || Array.isArray(obj.idleShutdownMinutes)) {
            return { ok: false, status: 400, code: 'INVALID_CHANGES', error: 'idleShutdownMinutes must be an object.' };
        }
        const rec = obj.idleShutdownMinutes;
        const idle = {};
        for (const cat of ['local', 'cli', 'ide']) {
            if (rec[cat] !== undefined) {
                const n = Number(rec[cat]);
                if (!Number.isFinite(n)) {
                    return { ok: false, status: 400, code: 'INVALID_CHANGES', error: `idleShutdownMinutes.${cat} must be a number.` };
                }
                idle[cat] = Math.max(MIN_IDLE_MIN, Math.min(MAX_IDLE_MIN, Math.round(n)));
            }
        }
        out.idleShutdownMinutes = idle;
    }
    return { ok: true, changes: out };
}
function buildHubHealthReport(state, _configs, nowMs = Date.now()) {
    const tasks = Array.isArray(state.tasks) ? state.tasks : [];
    const buckets = new Map();
    let totalOk = 0;
    for (const t of tasks) {
        const provider = t.provider || 'unknown';
        const model = t.model || 'unknown';
        const key = `${provider}::${model}`;
        let b = buckets.get(key);
        if (!b) {
            b = { provider, model, ok: 0, failed: 0, aborted: 0, durSum: 0, durCount: 0, errors: new Map() };
            buckets.set(key, b);
        }
        if (t.status === 'completed') {
            b.ok += 1;
            totalOk += 1;
        }
        else if (t.status === 'aborted' || t.status === 'interrupted') {
            b.aborted += 1;
        }
        else if (t.status === 'failed') {
            b.failed += 1;
        }
        const start = Date.parse(t.startedAt);
        const end = t.endedAt ? Date.parse(t.endedAt) : NaN;
        if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
            b.durSum += (end - start) / 1000;
            b.durCount += 1;
        }
        if (t.status !== 'completed' && t.error) {
            const norm = String(t.error).replace(/\s+/g, ' ').slice(0, 120);
            b.errors.set(norm, (b.errors.get(norm) ?? 0) + 1);
        }
    }
    for (const t of tasks) {
        const failedAttempts = Array.isArray(t.failedAttempts) ? t.failedAttempts : [];
        for (const attempt of failedAttempts) {
            if (!attempt || typeof attempt !== 'object')
                continue;
            const provider = typeof attempt.provider === 'string' && attempt.provider ? attempt.provider : 'unknown';
            const model = typeof attempt.model === 'string' && attempt.model ? attempt.model : 'unknown';
            const key = `${provider}::${model}`;
            let b = buckets.get(key);
            if (!b) {
                b = { provider, model, ok: 0, failed: 0, aborted: 0, durSum: 0, durCount: 0, errors: new Map() };
                buckets.set(key, b);
            }
            b.failed += 1;
            if (typeof attempt.error === 'string' && attempt.error.trim()) {
                const norm = attempt.error.replace(/\s+/g, ' ').trim().slice(0, 120);
                b.errors.set(norm, (b.errors.get(norm) ?? 0) + 1);
            }
        }
    }
    const providerStats = [...buckets.values()]
        .map((b) => {
        const total = b.ok + b.failed + b.aborted;
        const topErr = [...b.errors.entries()].sort((a, c) => c[1] - a[1])[0]?.[0];
        return {
            provider: b.provider,
            model: b.model,
            ok: b.ok,
            failed: b.failed,
            aborted: b.aborted,
            successRate: total > 0 ? Math.round((b.ok / total) * 100) / 100 : 0,
            avgDurationSec: b.durCount > 0 ? Math.round((b.durSum / b.durCount) * 10) / 10 : 0,
            ...(topErr ? { topError: topErr } : {}),
        };
    })
        .sort((a, b) => (b.ok + b.failed + b.aborted) - (a.ok + a.failed + a.aborted))
        .slice(0, 20);
    let activeCooldownCount = 0;
    let staleCooldownCount = 0;
    for (const entry of Object.values(state.cooldowns || {})) {
        const untilMs = entry?.until ? Date.parse(entry.until) : 0;
        if (Number.isFinite(untilMs) && untilMs > nowMs)
            activeCooldownCount += 1;
        else
            staleCooldownCount += 1;
    }
    const autoTune = normalizeAgentAutoTuneState(state.agentAutoTune);
    return {
        generatedAt: new Date(nowMs).toISOString(),
        autoTuneMode: autoTune.mode,
        pendingProposals: autoTune.proposals.filter((p) => p.status === 'pending').length,
        snapshotsAvailable: autoTune.snapshots.length,
        totalRecentTasks: tasks.length,
        overallSuccessRate: tasks.length > 0 ? Math.round((totalOk / tasks.length) * 100) / 100 : 1,
        providerPriorityOrder: state.providerPriority?.order ? [...state.providerPriority.order] : [],
        disabledProviders: Array.isArray(state.disabledProviders) ? [...state.disabledProviders] : [],
        activeCooldownCount,
        staleCooldownCount,
        providerStats,
    };
}
function createAutoTuneId(prefix) {
    return `${prefix}-${crypto.randomBytes(6).toString('hex')}`;
}
//# sourceMappingURL=autoTune.js.map